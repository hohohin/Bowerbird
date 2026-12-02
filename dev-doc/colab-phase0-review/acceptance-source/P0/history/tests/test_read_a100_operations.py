import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
from uuid import uuid4

import read_a100_operations as query


class FakeError(Exception):
    def __init__(self, stage, code, http_status):
        self.stage, self.code, self.http_status = stage, code, http_status


PROBE = SimpleNamespace(ProbeError=FakeError, json_object=lambda response, stage: response.body)


def response(body):
    return SimpleNamespace(status_code=200, body=body)


def failed(name, operation_metadata, reason="GPU_UNAVAILABLE", **details):
    return {"name": name, "done": True, "metadata": operation_metadata,
            "error": {"code": 9, "message": "PRIVATE_MESSAGE", "details": [
                {"@type": query.ERROR_INFO, "reason": reason, "domain": "PRIVATE_DOMAIN", **details},
                {"@type": "type.googleapis.com/google.rpc.DebugInfo", "reason": "UNTRUSTED_DEBUG"},
            ]}}


class OperationsTests(unittest.TestCase):
    def test_paginated_structured_match_and_no_identity_fields(self):
        requested = uuid4()
        not_requested = uuid4()
        operation = failed("operations/private-op-id", {}, metadata={"requestId": str(requested)})
        wrong = failed(f"operations/{not_requested.hex}", {"target": f"runtimes/bb-colab-phase0-{not_requested.hex}"})
        misleading = failed(f"operations/{requested.hex}", {"description": str(requested)})
        colab = Mock()
        colab.call.side_effect = [response({"operations": [wrong, misleading], "nextPageToken": "private-page-token"}),
                                  response({"operations": [operation]})]
        emitter = Mock()
        self.assertTrue(query.list_matching(PROBE, colab, [requested, not_requested], emitter))
        self.assertEqual(colab.call.call_args_list[1].kwargs, {"params": {"pageSize": 20, "pageToken": "private-page-token"}})
        self.assertEqual([call.args[1:3] for call in colab.call.call_args_list], [("GET", "/v1/operations")] * 2)
        self.assertEqual(emitter.call_args_list[-2].kwargs["reasons"], ["GPU_UNAVAILABLE"])
        actual = json.dumps([(call.args, call.kwargs) for call in emitter.call_args_list])
        for secret in ("PRIVATE_MESSAGE", "PRIVATE_DOMAIN", "private-op-id", "private-page-token", str(requested), "UNTRUSTED_DEBUG"):
            self.assertNotIn(secret, actual)

    def test_conflicts_and_false_matches_do_not_disclose_reason(self):
        request = uuid4()
        another = uuid4()
        one = failed("operations/one", {"runtimeId": f"runtimes/bb-colab-phase0-{request.hex}"})
        two = failed("operations/two", {"requestId": str(request)})
        conflict = failed("operations/conflict", {"requestId": str(another), "runtimeId": f"bb-colab-phase0-{request.hex}"})
        self.assertFalse(query.belongs_to(conflict, request))
        colab = Mock()
        colab.call.return_value = response({"operations": [one, two, conflict]})
        emit = Mock()
        self.assertFalse(query.list_matching(PROBE, colab, [request], emit))
        self.assertTrue(emit.call_args.kwargs["ambiguous"])
        self.assertNotIn("reasons", emit.call_args.kwargs)

    def test_unsupported_list_and_unverified_get(self):
        colab = Mock()
        colab.call.side_effect = FakeError("operation_list", "GRPC_12", 501)
        emit = Mock()
        self.assertFalse(query.list_matching(PROBE, colab, [uuid4()], emit))
        self.assertEqual(emit.call_args_list[0].kwargs["code"], "UNIMPLEMENTED")
        colab.call.side_effect = None
        colab.call.return_value = response(failed("operations/wrong", {}))
        self.assertFalse(query.get_known(PROBE, colab, ["operations/original"], emit))
        self.assertFalse(emit.call_args.kwargs["matched"])

    def test_exact_get_only_reports_valid_typed_grpc9_reason(self):
        colab = Mock()
        colab.call.return_value = response(failed("operations/original", {}, reason="TOKEN is not a reason"))
        emit = Mock()
        self.assertFalse(query.get_known(PROBE, colab, ["operations/original"], emit))
        self.assertTrue(emit.call_args.kwargs["matched"])
        self.assertEqual(emit.call_args.kwargs["reasons"], [])
        colab.call.return_value = response(failed("operations/original", {}))
        self.assertTrue(query.get_known(PROBE, colab, ["operations/original"], emit))
        self.assertEqual(emit.call_args.kwargs["reasons"], ["GPU_UNAVAILABLE"])


if __name__ == "__main__":
    unittest.main()
