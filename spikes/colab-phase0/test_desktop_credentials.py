import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch
from uuid import uuid4

import probe
import run_live


CLIENT = "1234-synthetic.apps.googleusercontent.com"
SECRET = "GOCSPX-synthetic-fixture"
PROJECT = "sample-colab-qa"


class DesktopCredentialsTests(unittest.TestCase):
    def setUp(self):
        self.operator = self.enterContext(patch("builtins.input"))
        self.hidden = self.enterContext(patch.object(run_live.getpass, "getpass"))
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.file = MagicMock(spec=Path)
        self.args = SimpleNamespace(quota_project=PROJECT, run_id=uuid4(), seconds=90,
                                    oauth_desktop_json=None, oauth_env_file=None)

    def source(self, payload):
        self.file.open.return_value = io.BytesIO(payload)

    def installed(self, project=PROJECT):
        return {"installed": {"project_id": project, "client_id": CLIENT, "client_secret": SECRET}}

    def test_desktop_json_is_used_once_in_the_original_oauth_flow_and_never_logged(self):
        self.source(json.dumps(self.installed()).encode())
        self.args.oauth_desktop_json = self.file
        evidence = io.StringIO()
        def simulate_cpu(*_):
            probe.emit("delete_readback", ok=True, http_status=404)

        with (patch.object(run_live.sys.stdin, "isatty", return_value=True),
              patch.object(run_live, "inspect_profile", return_value=True),
              patch.object(probe.requests, "__version__", "2.32.5"),
              patch.dict(run_live.sys.modules, {"websocket": Mock(__version__="1.9.2")}),
              patch.object(probe, "authorize", return_value="synthetic-access") as authorize,
              patch.object(probe, "run_cpu", side_effect=simulate_cpu),
              patch.object(probe, "emit") as console):
            self.assertEqual(run_live.run(probe, self.args, evidence), 0)
        authorize.assert_called_once()
        self.assertEqual(authorize.call_args.args[1:], (CLIENT, SECRET))
        self.file.open.assert_called_once_with("rb")
        self.operator.assert_not_called()
        self.hidden.assert_not_called()
        output = evidence.getvalue() + str(console.call_args_list)
        for private in (CLIENT, SECRET, "synthetic-access", str(self.file)):
            self.assertNotIn(private, output)

    def test_web_json_and_unrelated_desktop_project_are_rejected_without_prompting(self):
        self.args.oauth_desktop_json = self.file
        for payload, code in (({"web": self.installed()["installed"]}, "DESKTOP_OAUTH_JSON_REQUIRED"),
                              (self.installed("unrelated-project"), "DESKTOP_OAUTH_PROJECT_MISMATCH")):
            with self.subTest(code=code):
                self.source(json.dumps(payload).encode())
                with self.assertRaises(probe.ProbeError) as rejected:
                    run_live.desktop_credentials(probe, self.args)
                self.assertEqual(rejected.exception.code, code)
                self.assertNotIn(SECRET, str(rejected.exception))
        self.operator.assert_not_called()
        self.hidden.assert_not_called()

    def test_quoted_dotenv_only_uses_selected_keys_and_never_expands_other_values(self):
        self.args.oauth_env_file = self.file
        self.source((f'\ufeff# heading\r\nexport COLAB_DESKTOP_CLIENT_ID = "{CLIENT}" # retained\r\n'
                     f"COLAB_DESKTOP_CLIENT_SECRET='{SECRET}'\r\nCOLAB_DESKTOP_PROJECT_ID={PROJECT}\r\n"
                     'GOOGLE_OAUTH_CLIENT_SECRET="$(do-not-evaluate)"\r\n').encode())
        self.assertEqual(run_live.desktop_credentials(probe, self.args), (CLIENT, SECRET))
        self.operator.assert_not_called()
        self.hidden.assert_not_called()

    def test_process_environment_prompts_only_for_missing_secret(self):
        os.environ["COLAB_DESKTOP_CLIENT_ID"] = CLIENT
        os.environ["GEMINI_CLIENT_SECRET"] = "unrelated"
        self.hidden.return_value = SECRET
        self.assertEqual(run_live.desktop_credentials(probe, self.args), (CLIENT, SECRET))
        self.hidden.assert_called_once()
        self.operator.assert_not_called()

    def test_selected_malformed_assignment_never_interpolates_or_prompts(self):
        self.args.oauth_env_file = self.file
        self.source(b"COLAB_DESKTOP_CLIENT_ID='$(unrelated)'\nCOLAB_DESKTOP_CLIENT_ID=duplicate\n")
        with self.assertRaises(probe.ProbeError) as rejected:
            run_live.desktop_credentials(probe, self.args)
        self.assertEqual(rejected.exception.code, "DESKTOP_CREDENTIALS_FILE_INVALID")
        self.operator.assert_not_called()
        self.hidden.assert_not_called()
