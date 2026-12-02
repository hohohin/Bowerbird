use super::*;
use crate::commands::colab_api::Attempt;

fn plan(mode: Mode) -> Plan {
    Plan::new(mode, ModelSources::approved(Vec::new()).unwrap()).unwrap()
}

#[test]
fn colab_manifest_projects_all_six_exact_modes() {
    for (mode, count, total) in [
        (Mode::Frames, 5, 42_030_035_159),
        (Mode::Text, 5, 42_030_035_159),
        (Mode::Reference, 4, 40_073_842_159),
        (Mode::R2v, 4, 40_073_842_159),
        (Mode::Image, 3, 49_289_162_266),
        (Mode::Edit, 3, 49_289_162_266),
    ] {
        let plan = plan(mode);
        assert_eq!(plan.artifacts.len(), count, "{mode:?}");
        assert_eq!(plan.total, total, "{mode:?}");
        assert!(plan
            .artifacts
            .iter()
            .all(|entry| entry.relative_path.starts_with("models/")
                && !entry.relative_path.ends_with(".7z")));
    }
    assert_ne!(
        plan(Mode::Frames).artifacts[0],
        plan(Mode::Reference).artifacts[0]
    );
}

#[test]
fn colab_hardware_gate_requires_one_exact_supported_gpu_and_22_gib() {
    for (gpu, line) in [
        (
            Gpu::G4,
            "NVIDIA RTX PRO 6000 Blackwell Server Edition, 22528\n",
        ),
        (Gpu::L4, "NVIDIA L4, 23034\n"),
        (Gpu::A100, "NVIDIA A100-SXM4-40GB, 40536\n"),
        (Gpu::A100, "NVIDIA A100 80GB PCIe, 81920\n"),
    ] {
        assert!(validate_gpu(gpu, line).is_ok(), "{line}");
    }
    for (gpu, line) in [
        (Gpu::L4, "NVIDIA T4, 22528"),
        (Gpu::L4, "NVIDIA L4, 22528\nNVIDIA L4, 22528\n"),
        (Gpu::L4, ""),
        (Gpu::A100, "NVIDIA A100-SXM4-80GB MIG 1g.10gb, 22528"),
        (
            Gpu::G4,
            "NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 95000",
        ),
        (Gpu::G4, "NVIDIA RTX PRO 6000 Blackwell, 95000"),
        (Gpu::A100, "NVIDIA A100-SCAM-99GB, 95000"),
    ] {
        assert_eq!(
            validate_gpu(gpu, line),
            Err(BootstrapError::Guest(Code::UnexpectedGuestGpu))
        );
    }
    assert_eq!(
        validate_gpu(Gpu::L4, "L4, 22527"),
        Err(BootstrapError::Guest(Code::InsufficientGuestVram))
    );
    assert_eq!(validate_gpu(Gpu::L4, "L4, 22528"), Ok(22528));
}

#[test]
fn colab_t4_hardware_gate_accepts_both_names_at_its_own_vram_minimum() {
    assert_eq!(validate_gpu(Gpu::T4, "Tesla T4, 15360"), Ok(15_360));
    assert_eq!(validate_gpu(Gpu::T4, "NVIDIA Tesla T4, 15360"), Ok(15_360));
    assert_eq!(validate_gpu(Gpu::T4, "T4, 14848"), Ok(14_848));
    assert_eq!(
        validate_gpu(Gpu::T4, "T4, 14847"),
        Err(BootstrapError::Guest(Code::InsufficientGuestVram))
    );
    assert_eq!(
        validate_gpu(Gpu::T4, "NVIDIA L4, 22528"),
        Err(BootstrapError::Guest(Code::UnexpectedGuestGpu))
    );
}

#[test]
fn colab_progress_is_bound_to_the_attempt_nonce_and_enum_values() {
    let scope = GuestScope::new(Attempt::new());
    let plan = plan(Mode::Frames);
    let mut binding = scope.binding();
    binding["value"] = serde_json::to_value(plan.initial()).unwrap();
    let status = parse_report::<Progress>(binding.to_string().as_bytes(), &scope)
        .unwrap()
        .checked(&plan)
        .unwrap();
    assert_eq!(status, plan.initial());
    assert!(parse_report::<Progress>(
        binding.to_string().as_bytes(),
        &GuestScope::new(scope.attempt.clone())
    )
    .is_err());
    binding["value"]["code"] = "provider_query_with_secret".into();
    assert!(parse_report::<Progress>(binding.to_string().as_bytes(), &scope).is_err());
    binding["value"]["code"] = serde_json::Value::Null;
    binding["value"]["release"] = "confirmed".into();
    assert!(
        parse_report::<Progress>(binding.to_string().as_bytes(), &scope)
            .unwrap()
            .checked(&plan)
            .is_err()
    );
}

#[test]
fn colab_model_source_urls_are_supplied_only_as_native_kernel_input() {
    let artifact = plan(Mode::Frames).artifacts[0];
    let fixture = "https://fixture.invalid/model?signature=synthetic-secret";
    let sources = ModelSources::approved(vec![(artifact, Url::parse(fixture).unwrap())]).unwrap();
    let plan = Plan::new(Mode::Frames, sources).unwrap();
    assert!(plan.source_input().unwrap().contains("synthetic-secret"));
    let public = guest_script(json!({"items": plan.artifacts}), include_str!("guest.py"));
    assert!(!public.contains("synthetic-secret"));
    let source = ModelSources::approved(vec![(
        artifact,
        Url::parse("https://user:pass@fixture.invalid/model").unwrap(),
    )]);
    assert!(matches!(
        source,
        Err(BootstrapError::Guest(Code::InvalidModelSource))
    ));
}
