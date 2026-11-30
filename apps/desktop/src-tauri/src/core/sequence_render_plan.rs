//! Shared, frozen sequence timeline for native playback and offline export.
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub crf: u8,
    #[serde(default)]
    pub include_placeholder_fallback: bool,
}
impl Preset {
    pub fn validate(&self) -> AppResult<()> {
        if self.width < 2
            || self.height < 2
            || self.width > 8192
            || self.height > 8192
            || self.width % 2 != 0
            || self.height % 2 != 0
            || !self.fps.is_finite()
            || !(1.0..=120.0).contains(&self.fps)
            || self.crf > 51
        {
            return Err(AppError::Media("导出尺寸、帧率或画质无效".into()));
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub slot_id: String,
    pub node_id: String,
    pub title: String,
    pub asset_id: Option<String>,
    pub path: Option<PathBuf>,
    pub version: String,
    pub sha256: Option<String>,
    pub poster_path: Option<PathBuf>,
    pub in_ms: i64,
    pub out_ms: i64,
    pub speed: f64,
    pub gain: f64,
    pub fade_in_ms: i64,
    pub fade_out_ms: i64,
    pub start_ms: i64,
    pub duration_ms: i64,
    pub overlap_next_ms: i64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanBgm {
    #[serde(flatten)]
    pub settings: super::canvas_sequence::Bgm,
    pub path: PathBuf,
    pub version: String,
    pub sha256: Option<String>,
    pub duration_ms: i64,
}

impl PlanBgm {
    fn filters(&self, index: usize, timeline_ms: i64) -> AppResult<String> {
        let b = &self.settings;
        b.validate(self.duration_ms)?;
        let excerpt = self.duration_ms - b.offset_ms;
        let play_ms = if b.looping { timeline_ms } else { timeline_ms.min(excerpt) };
        let mut audio = format!(
            "[{index}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start={}:end={},asetpts=PTS-STARTPTS",
            seconds(b.offset_ms), seconds(self.duration_ms));
        if b.looping && excerpt < timeline_ms {
            let samples = excerpt.checked_mul(48).filter(|n| *n <= i64::from(i32::MAX))
                .ok_or_else(|| AppError::Media("循环音乐区间过长".into()))?;
            audio.push_str(&format!(",apad,atrim=end_sample={samples},aloop=loop=-1:size={samples}:start=0"));
        }
        audio.push_str(&format!(",atrim=duration={},volume={}", seconds(play_ms), b.volume));
        let fade_in = b.fade_in_ms.min(play_ms);
        let fade_out = b.fade_out_ms.min(play_ms);
        if fade_in > 0 { audio.push_str(&format!(",afade=t=in:st=0:d={}",seconds(fade_in))); }
        if fade_out > 0 { audio.push_str(&format!(",afade=t=out:st={}:d={}",seconds(play_ms-fade_out),seconds(fade_out))); }
        audio.push_str("[bgm]");
        Ok(audio)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanVoiceClip {
    pub id: String,
    pub asset_id: String,
    pub path: PathBuf,
    pub version: String,
    pub sha256: Option<String>,
    pub start_ms: i64,
    pub in_ms: i64,
    pub out_ms: i64,
    pub volume: f64,
    pub duck_bgm_db: f64,
}

impl PlanVoiceClip {
    // Attack and release are linear in amplitude on the sequence clock.
    // A short utterance releases from the gain actually reached at its end.
    fn duck_expression(&self) -> String {
        let peak = ((self.out_ms - self.in_ms) as f64 / 150.).min(1.);
        let attenuation = 1. - 10_f64.powf(self.duck_bgm_db / 20.);
        let end = self.start_ms + (self.out_ms - self.in_ms);
        format!("1-{attenuation:.9}*clip(min((t-{})/0.15,{peak:.9}*(1-(t-{})/0.15)),0,{peak:.9})",
            seconds(self.start_ms), seconds(end))
    }
}

// Overlapping utterances apply the deepest attenuation once.
fn minimum(expressions: &[String]) -> String {
    match expressions {
        [] => "1".into(),
        [one] => one.clone(),
        many => {
            let (left, right) = many.split_at(many.len() / 2);
            format!("min({},{})", minimum(left), minimum(right))
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPlan {
    pub project_id: String,
    pub sequence_id: String,
    pub revision: i64,
    pub title: String,
    pub section_node_id: Option<String>,
    pub preset: Preset,
    pub duration_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bgm: Option<PlanBgm>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub voice_clips: Vec<PlanVoiceClip>,
    pub segments: Vec<Segment>,
}

impl MediaPlan {
    /// Incoming and outgoing overlaps together must leave at most two simultaneous media sources.
    pub fn place(&mut self) -> AppResult<()> {
        self.preset.validate()?;
        if self.segments.is_empty() {
            return Err(AppError::Media("播放线尚无镜头".into()));
        }
        let mut start_ms: i64 = 0;
        let mut incoming = 0;
        let last = self.segments.len() - 1;
        for (index, seg) in self.segments.iter_mut().enumerate() {
            if seg.duration_ms < 200
                || seg.overlap_next_ms < 0
                || (index == last && seg.overlap_next_ms != 0)
                || incoming + seg.overlap_next_ms > seg.duration_ms
                || seg.overlap_next_ms >= seg.duration_ms
                || incoming >= seg.duration_ms
            {
                return Err(AppError::Media("转场重叠超过相邻镜头的可用时长".into()));
            }
            seg.start_ms = start_ms;
            start_ms = start_ms
                .checked_add(seg.duration_ms - seg.overlap_next_ms)
                .ok_or_else(|| AppError::Media("序列过长".into()))?;
            incoming = seg.overlap_next_ms;
        }
        self.duration_ms = start_ms;
        Ok(())
    }

    /// Build a single FFmpeg filter graph with one source per segment.
    /// Non-video inputs are prepared by the caller; no untrusted text appears in the graph.
    pub fn filters(&self, has_audio: &[bool]) -> AppResult<String> {
        let starts: Vec<_> = self
            .segments
            .iter()
            .map(|s| s.in_ms as f64 / 1000.)
            .collect();
        self.filters_at(has_audio, &starts)
    }
    pub fn filters_at(&self, has_audio: &[bool], display_starts: &[f64]) -> AppResult<String> {
        if self.segments.is_empty()
            || has_audio.len() != self.segments.len()
            || display_starts.len() != self.segments.len()
        {
            return Err(AppError::Media("导出媒体计划不完整".into()));
        }
        let mut graph = Vec::new();
        let p = &self.preset;
        for (i, s) in self.segments.iter().enumerate() {
            let duration = seconds(s.duration_ms);
            let start = seconds(s.in_ms);
            let end = seconds(s.out_ms);
            let mut video = if s.path.is_some() {
                format!("[{i}:v:0]settb=AVTB,setpts=PTS-STARTPTS,trim=start={:.6}:end={end},setpts='max(0,(PTS-{start}/TB)/{})'", display_starts[i],s.speed)
            } else {
                format!("[{i}:v:0]setpts=PTS-STARTPTS")
            };
            if s.path.is_none() && s.poster_path.is_none() {
                video.push_str(&format!(",drawtext=textfile=caption-{i}.txt:expansion=none:fontsize={}:fontcolor=0xd8dfe3:x=(w-tw)/2:y=(h-th)/2", (p.height/19).max(14)));
            }
            graph.push(format!("{video},fps={fps}:start_time=0:round=up,scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1,trim=duration={duration},settb=AVTB,setpts=PTS-STARTPTS[v{i}]",fps=p.fps,w=p.width,h=p.height));
            let mut audio = if has_audio[i] {
                format!(
                    "[{i}:a:0]atrim=start={start}:end={end},asetpts=PTS-STARTPTS,atempo={},",
                    s.speed
                )
            } else {
                "anullsrc=r=48000:cl=stereo,".into()
            };
            audio.push_str(&format!("aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration={duration},volume={}",s.gain));
            if s.fade_in_ms > 0 {
                audio.push_str(&format!(",afade=t=in:st=0:d={}", seconds(s.fade_in_ms)));
            }
            if s.fade_out_ms > 0 {
                audio.push_str(&format!(
                    ",afade=t=out:st={}:d={}",
                    seconds(s.duration_ms - s.fade_out_ms),
                    seconds(s.fade_out_ms)
                ));
            }
            let prev_overlap = i
                .checked_sub(1)
                .map_or(0, |idx| self.segments[idx].overlap_next_ms);
            if i > 0 && prev_overlap == 0 {
                audio.push_str(",afade=t=in:st=0:d=0.012");
            }
            if i + 1 < self.segments.len() && s.overlap_next_ms == 0 {
                audio.push_str(&format!(
                    ",afade=t=out:st={}:d=0.012",
                    seconds(s.duration_ms - 12)
                ));
            }
            graph.push(format!("{audio}[a{i}]"));
        }
        let mut v = "v0".to_owned();
        let mut a = "a0".to_owned();
        for i in 1..self.segments.len() {
            let overlap = self.segments[i - 1].overlap_next_ms;
            if overlap == 0 {
                graph.push(format!(
                    "[{v}][{a}][v{i}][a{i}]concat=n=2:v=1:a=1[vc{i}][ac{i}]"
                ));
            } else {
                graph.push(format!(
                    "[{v}][v{i}]xfade=transition=fade:duration={}:offset={}[vc{i}]",
                    seconds(overlap),
                    seconds(self.segments[i].start_ms)
                ));
                graph.push(format!(
                    "[{a}][a{i}]acrossfade=d={}:c1=tri:c2=tri[ac{i}]",
                    seconds(overlap)
                ));
            }
            v = format!("vc{i}");
            a = format!("ac{i}");
        }
        graph.push(format!("[{v}]format=yuv420p[vout]"));
        let mut mix = vec![a];
        let voice_index = self.segments.len() + usize::from(self.bgm.is_some());
        if let Some(bgm) = &self.bgm {
            graph.push(bgm.filters(self.segments.len(), self.duration_ms)?);
            let reductions: Vec<_> = self.voice_clips.iter().filter(|v| v.duck_bgm_db < 0.)
                .map(PlanVoiceClip::duck_expression).collect();
            if reductions.is_empty() {
                mix.push("bgm".into());
            } else {
                // 120 samples = 2.5 ms at 48 kHz. Evaluate the same envelope as Web Audio.
                graph.push(format!("[bgm]asetnsamples=n=120:p=0,volume='{}':eval=frame[ducked]", minimum(&reductions)));
                mix.push("ducked".into());
            }
        }
        for (i, clip) in self.voice_clips.iter().enumerate() {
            let input = voice_index + i;
            graph.push(format!(
                "[{input}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start={}:end={},asetpts=PTS-STARTPTS,volume={},adelay={}:all=1[voice{i}]",
                seconds(clip.in_ms), seconds(clip.out_ms), clip.volume, clip.start_ms));
            mix.push(format!("voice{i}"));
        }
        if mix.len() == 1 {
            graph.push(format!("[{}]anull[aout]", mix[0]));
        } else {
            graph.push(format!("[{}]amix=inputs={}:duration=first:normalize=0[aout]", mix.join("]["), mix.len()));
        }
        Ok(graph.join(";\n"))
    }
}
pub fn seconds(ms: i64) -> String {
    format!("{:.6}", ms as f64 / 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn segment(duration_ms: i64, overlap_next_ms: i64) -> Segment {
        Segment {
            slot_id: "slot".into(),
            node_id: "card".into(),
            title: "镜头".into(),
            asset_id: None,
            path: None,
            version: String::new(),
            sha256: None,
            poster_path: None,
            in_ms: 0,
            out_ms: duration_ms,
            speed: 1.0,
            gain: 1.0,
            fade_in_ms: 0,
            fade_out_ms: 0,
            start_ms: 0,
            duration_ms,
            overlap_next_ms,
        }
    }
    fn plan(segments: Vec<Segment>) -> MediaPlan {
        MediaPlan {
            project_id: "project".into(),
            sequence_id: "seq".into(),
            revision: 1,
            title: "片".into(),
            section_node_id: None,
            preset: Preset {
                width: 320,
                height: 180,
                fps: 30.0,
                crf: 23,
                include_placeholder_fallback: true,
            },
            duration_ms: 0,
            bgm: None,
            voice_clips: Vec::new(),
            segments,
        }
    }
    #[test]
    fn overlap_positions_are_shared_by_preview_and_encoding() {
        let mut p = plan(vec![segment(1000, 300), segment(1500, 0), segment(1000, 0)]);
        p.place().unwrap();
        assert_eq!((p.segments[1].start_ms, p.duration_ms), (700, 3200));
        let filter = p.filters(&[false, false, false]).unwrap();
        assert!(filter.contains("duration=0.300000:offset=0.700000"));
        assert!(filter.contains("acrossfade=d=0.300000"));
    }
    #[test]
    fn frozen_bgm_keeps_the_audio_source_and_old_exports_remain_readable() {
        let mut plan = plan(vec![segment(1000, 0)]);
        plan.place().unwrap();
        let legacy = serde_json::to_value(&plan).unwrap();
        assert!(legacy.get("bgm").is_none());
        let recovered: MediaPlan = serde_json::from_value(legacy).unwrap();
        assert!(recovered.bgm.is_none());
        assert!(recovered.voice_clips.is_empty());
        assert!(recovered.filters(&[false]).unwrap().contains("anull[aout]"));

        let input = serde_json::json!({"assetId":"song","volume":0.25,"fadeInMs":50,
            "fadeOutMs":200,"offsetMs":100,"loop":true,"path":"song.wav","version":"original",
            "sha256":"frozen-hash","durationMs":400});
        plan.bgm = Some(serde_json::from_value(input.clone()).unwrap());
        let json = serde_json::to_value(&plan).unwrap();
        assert_eq!(json["bgm"], input);
        let recovered: MediaPlan = serde_json::from_value(json).unwrap();
        let graph = recovered.filters(&[false]).unwrap();
        assert!(graph.contains("[1:a:0]"));
        assert!(graph.contains("atrim=start=0.100000:end=0.400000"));
        assert!(graph.contains("aloop=loop=-1:size=14400"));
        assert!(graph.contains("afade=t=out:st=0.800000:d=0.200000"));
        assert!(graph.contains("amix=inputs=2:duration=first:normalize=0"));

        let bgm = plan.bgm.as_mut().unwrap();
        bgm.settings.looping = false;
        let graph = plan.filters(&[false]).unwrap();
        assert!(!graph.contains("aloop"));
        assert!(graph.contains("afade=t=out:st=0.100000:d=0.200000"));
    }
    #[test]
    fn refuses_three_sources_and_dangling_overlap() {
        let mut p = plan(vec![segment(800, 350), segment(600, 350), segment(800, 0)]);
        assert!(p.place().is_err());
        assert!(plan(vec![segment(800, 30)]).place().is_err());
    }
}
