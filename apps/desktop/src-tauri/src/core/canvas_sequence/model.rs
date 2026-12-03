use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};

fn one() -> f64 {
    1.0
}
fn default_duration() -> i64 {
    5_000
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoClip {
    pub in_ms: i64,
    pub out_ms: i64,
    #[serde(default = "one")]
    pub speed: f64,
    #[serde(default = "one")]
    pub volume: f64,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub fade_in_ms: i64,
    #[serde(default)]
    pub fade_out_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub beat_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_reason: Option<String>,
}
impl VideoClip {
    pub fn full(duration_ms: i64) -> Self {
        Self {
            in_ms: 0,
            out_ms: duration_ms,
            speed: 1.,
            volume: 1.,
            muted: false,
            fade_in_ms: 0,
            fade_out_ms: 0,
            beat_label: None,
            source_reason: None,
        }
    }
    pub fn effective_ms(&self) -> i64 {
        ((self.out_ms.saturating_sub(self.in_ms)) as f64 / self.speed).round() as i64
    }
    pub fn validate(&self, source_ms: i64) -> AppResult<()> {
        if self.in_ms < 0
            || self.out_ms > source_ms
            || self.out_ms.saturating_sub(self.in_ms) < 200
            || !(0.5..=2.).contains(&self.speed)
            || !(0.0..=2.0).contains(&self.volume)
            || self.effective_ms() < 200
            || self.fade_in_ms < 0
            || self.fade_out_ms < 0
            || self.fade_in_ms.saturating_add(self.fade_out_ms) > self.effective_ms()
        {
            return Err(invalid("片段时间、速度、音量或淡入淡出不在有效范围内"));
        }
        Ok(())
    }
}
pub(super) fn invalid(message: &str) -> AppError {
    AppError::Other(message.into())
}
pub(super) fn conflict() -> AppError {
    invalid("REVISION_CONFLICT：播放线已修改，请刷新后重试")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Transition {
    Cut,
    Dissolve { duration_ms: i64 },
}
impl Transition {
    pub fn overlap(&self) -> i64 {
        match self {
            Self::Cut => 0,
            Self::Dissolve { duration_ms } => *duration_ms,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotKind {
    Clip,
    Generation,
    Bridge,
}
impl SlotKind {
    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Clip => "clip",
            Self::Generation => "generation",
            Self::Bridge => "bridge",
        }
    }
    pub(super) fn parse(s: &str) -> AppResult<Self> {
        match s {
            "clip" => Ok(Self::Clip),
            "generation" => Ok(Self::Generation),
            "bridge" => Ok(Self::Bridge),
            _ => Err(invalid("镜头种类无效")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Take {
    pub id: String,
    pub node_id: String,
    pub asset_id: String,
    pub source_version: String,
    pub output_key: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    pub id: String,
    pub slot_kind: SlotKind,
    pub source_node_id: String,
    pub active_take_id: Option<String>,
    pub planned_duration_ms: i64,
    pub transition: Transition,
    pub takes: Vec<Take>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bgm {
    pub asset_id: String,
    #[serde(default = "one")]
    pub volume: f64,
    #[serde(default)]
    pub fade_in_ms: i64,
    #[serde(default)]
    pub fade_out_ms: i64,
    #[serde(default)]
    pub offset_ms: i64,
    #[serde(default, rename = "loop")]
    pub looping: bool,
}

impl Bgm {
    pub(crate) fn validate(&self, source_ms: i64) -> AppResult<()> {
        if !(0.0..=2.).contains(&self.volume)
            || self.fade_in_ms < 0 || self.fade_out_ms < 0
            || self.offset_ms < 0 || self.offset_ms >= source_ms {
            return Err(invalid("背景音乐的音量、起播位置或淡变时长无效"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Document {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub section_node_id: Option<String>,
    pub aspect_ratio: String,
    pub fps_num: i64,
    pub fps_den: i64,
    #[serde(default)]
    pub bgm: Option<Bgm>,
    #[serde(default)]
    pub voice_clips: Vec<super::voice_track::VoiceClip>,
    pub slots: Vec<Slot>,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSlot {
    #[serde(flatten)]
    pub slot: Slot,
    pub primary_node_id: String,
    pub state: String,
    pub prompt: Option<String>,
    pub reference_asset_id: Option<String>,
    pub media_error: Option<String>,
    pub asset_id: Option<String>,
    pub clip: Option<VideoClip>,
    pub effective_ms: i64,
    pub start_ms: i64,
}
impl std::ops::Deref for SnapshotSlot {
    type Target = Slot;
    fn deref(&self) -> &Slot {
        &self.slot
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceSnapshot {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub section_node_id: Option<String>,
    pub revision: i64,
    pub aspect_ratio: String,
    pub fps_num: i64,
    pub fps_den: i64,
    pub duration_ms: i64,
    #[serde(default)]
    pub bgm: Option<Bgm>,
    #[serde(default)]
    pub voice_clips: Vec<super::voice_track::SnapshotVoiceClip>,
    pub slots: Vec<SnapshotSlot>,
    pub latest_export: Option<serde_json::Value>,
    #[serde(default)]
    pub loose: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotInput {
    pub slot_kind: SlotKind,
    pub primary_node_id: String,
    #[serde(default = "default_duration")]
    pub planned_duration_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum EditOp {
    CreateSequence {
        title: Option<String>,
        aspect_ratio: Option<String>,
        section_node_id: Option<String>,
        #[serde(default)]
        node_ids: Vec<String>,
        #[serde(default)]
        slots: Vec<SlotInput>,
    },
    InsertSlot {
        index: usize,
        slot_kind: SlotKind,
        primary_node_id: String,
        #[serde(default = "default_duration")]
        planned_duration_ms: i64,
    },
    ReorderSlots {
        ordered_slot_ids: Vec<String>,
    },
    RemoveSlot {
        slot_id: String,
    },
    UpdateClipRange {
        node_id: String,
        in_ms: i64,
        out_ms: i64,
        speed: Option<f64>,
        volume: Option<f64>,
        muted: Option<bool>,
        fade_in_ms: Option<i64>,
        fade_out_ms: Option<i64>,
    },
    SplitSlot {
        slot_id: String,
        at_timeline_offset_ms: i64,
    },
    AttachAltTake {
        slot_id: String,
        node_id: String,
    },
    SwitchActiveTake {
        slot_id: String,
        target_node_id: Option<String>,
        take_id: Option<String>,
    },
    ReplaceSlotNode {
        slot_id: String,
        node_id: String,
    },
    AttachVoiceClip {
        voice_node_id: Option<String>,
        asset_id: Option<String>,
        linked_slot_id: Option<String>,
        start_ms: i64,
    },
    UpdateVoiceClip { voice_clip_id: String, patch: super::voice_track::VoiceClipPatch },
    RemoveVoiceClip { voice_clip_id: String },
    AlignSlotToVoice { voice_clip_id: String },
    SetBgm { bgm: Bgm },
    ClearBgm,
    SetTransition {
        slot_id: String,
        transition: Transition,
    },
    CreateBridge {
        left_slot_id: String,
        right_slot_id: String,
        card: serde_json::Value,
    },
    CreateDerivative {
        slot_id: String,
        card: serde_json::Value,
    },
    DisconnectSlots {
        left_slot_id: String,
        right_slot_id: String,
    },
    JoinSequences {
        left_slot_id: String,
        right_slot_id: String,
        other_sequence_id: String,
        other_revision: i64,
    },
    DeleteSequence,
    Restore {
        token: String,
    },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MutateRequest {
    pub project_id: String,
    pub sequence_id: Option<String>,
    pub expected_revision: Option<i64>,
    pub gesture_id: Option<String>,
    pub op: EditOp,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationResult {
    pub sequence_id: String,
    pub revision: i64,
    pub snapshot: Option<SequenceSnapshot>,
    pub inverse_op: EditOp,
}
