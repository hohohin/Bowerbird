export interface PlaybackSegment {
  slotId: string;
  nodeId: string;
  title: string;
  assetId: string | null;
  path: string | null;
  version: string;
  sha256?: string | null;
  posterPath?: string | null;
  inMs: number;
  outMs: number;
  speed: number;
  gain: number;
  fadeInMs: number;
  fadeOutMs: number;
  startMs: number;
  durationMs: number;
  overlapNextMs: number;
}
export interface PlaybackBgm {
  assetId: string;
  path: string;
  version: string;
  sha256?: string | null;
  durationMs: number;
  volume: number;
  fadeInMs: number;
  fadeOutMs: number;
  offsetMs: number;
  loop: boolean;
}
export interface PlaybackVoiceClip {
  id: string;
  assetId: string;
  path: string;
  version: string;
  sha256?: string | null;
  startMs: number;
  inMs: number;
  outMs: number;
  volume: number;
  duckBgmDb: number;
}
export interface PlaybackPlan {
  projectId: string;
  sequenceId: string;
  revision: number;
  durationMs: number;
  preset: { width: number; height: number };
  segments: PlaybackSegment[];
  bgm?: PlaybackBgm | null;
  voiceClips?: PlaybackVoiceClip[];
}
export interface PlaybackState {
  playheadMs: number;
  activeSlotId: string | null;
  isPlaying: boolean;
  buffering: boolean;
  error: string | null;
}
type Decoder = { video: HTMLVideoElement; key: string; gain?: GainNode; source?: MediaElementAudioSourceNode; playing: boolean; pendingSeek: number | null; };
type VoicePlayer = {
  clip: PlaybackVoiceClip;
  element: HTMLAudioElement;
  source?: MediaElementAudioSourceNode;
  gain?: GainNode;
  align: boolean;
};
type LocalMediaUrl = (path: string, version: string) => string;
const clamp = (x: number, low: number, high: number) => Math.max(low, Math.min(high,x));
const end = (s: PlaybackSegment) => s.startMs + s.durationMs;

const duckRampMs = 150;
const voiceEnd = (c: PlaybackVoiceClip) => c.startMs + (c.outMs - c.inMs);

function voiceDuck(clip: PlaybackVoiceClip, ms: number) {
  const peak = Math.min(1, (clip.outMs - clip.inMs) / duckRampMs);
  const attack = (ms - clip.startMs) / duckRampMs;
  const release = peak * (1 - (ms - voiceEnd(clip)) / duckRampMs);
  return 1 - (1 - 10 ** (clip.duckBgmDb / 20)) * clamp(Math.min(attack, release), 0, peak);
}

/** Owns one transport and three bounded, reusable decoders for a preview dock. */
export class SequencePlaybackEngine {
  private plan: PlaybackPlan | null = null;
  private readonly pool: Decoder[];
  private readonly ctx: CanvasRenderingContext2D;
  private readonly layer = document.createElement("canvas");
  private readonly listeners = new Set<(value: PlaybackState) => void>();
  private readonly posters = new Map<string, HTMLImageElement>();
  private audio?: AudioContext;
  private music?: HTMLAudioElement;
  private musicSource?: MediaElementAudioSourceNode;
  private musicGain?: GainNode;
  private duckGain?: GainNode;
  private readonly voices = new Map<string, VoicePlayer>();
  private readonly failedVoices = new Set<string>();
  private musicCycle = -1;
  private alignMusic = true;
  private transportRate = 1;
  private viewport?: { width: number; height: number; dpr: number };
  private time = 0;
  private running = false;
  private buffering = false;
  private error: string | null = null;
  private frame = 0;
  private last = 0;
  private emitted = -Infinity;
  private generation = 0;
  private disposed = false;
  private scrubbing = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private onVisibility = () => {
    clearTimeout(this.idleTimer);
    if (document.hidden) this.idleTimer = setTimeout(() => this.dispose(), 30_000);
  };

  constructor(private readonly canvas: HTMLCanvasElement, private readonly mediaUrl: LocalMediaUrl) {
    const context = canvas.getContext("2d");
    if (!context) throw Error("无法创建序列预览画面");
    this.ctx = context;
    this.pool = Array.from({length:3}, () => {
      const video = document.createElement("video");
      video.crossOrigin = "anonymous"; video.preload = "auto"; video.playsInline = true; video.muted = true;
      return {video,key:"",playing:false,pendingSeek:null};
    });
    document.addEventListener("visibilitychange",this.onVisibility);
  }

  get isDisposed() {return this.disposed;}
  get isPlaying() {return this.running;}

  setPlaybackRate(rate: number) {
    if (!Number.isFinite(rate) || rate <= 0 || this.disposed) return;
    this.transportRate = rate;
    this.last = performance.now();
    this.queue();
  }

  setPreset(width: number, height: number) {
    if (this.disposed || !this.plan || !Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) return;
    if (this.plan.preset.width === width && this.plan.preset.height === height) return;
    this.plan = { ...this.plan, preset: { width, height } };
    this.resizeSurface();
  }

  resize(width: number, height: number, dpr = window.devicePixelRatio || 1) {
    if (this.disposed || ![width, height, dpr].every(n => Number.isFinite(n) && n > 0)) return;
    this.viewport = { width, height, dpr };
    this.resizeSurface();
  }

  private resizeSurface() {
    const preset = this.plan?.preset;
    if (!preset) return;
    const box = this.viewport;
    const scale = box ? Math.min(box.width / preset.width, box.height / preset.height) * box.dpr : 1;
    const width = Math.max(1, Math.round(preset.width * scale));
    const height = Math.max(1, Math.round(preset.height * scale));
    if (this.canvas.width === width && this.canvas.height === height &&
        this.layer.width === width && this.layer.height === height) return;
    this.canvas.width = this.layer.width = width;
    this.canvas.height = this.layer.height = height;
    this.queue();
  }

  subscribe(listener: (state: PlaybackState) => void) {
    this.listeners.add(listener); listener(this.state());
    return () => { this.listeners.delete(listener); };
  }

  load(plan: PlaybackPlan) {
    if (this.disposed) throw Error("预览坞已关闭");
    const same = this.plan?.projectId === plan.projectId && this.plan.sequenceId === plan.sequenceId;
    this.generation++; this.scrubbing=false; this.stopPlayers(); this.plan=plan; this.time=same?Math.min(this.time,plan.durationMs):0;
    this.running=false; this.error=null; this.buffering=false;
    this.resizeSurface();
    for (const player of this.voices.values()) this.releaseVoice(player);
    this.failedVoices.clear();
    this.loadMusic(plan.bgm);
    this.posters.clear(); this.draw(this.time,false); this.emit(true);
  }

  play() {
    if (this.disposed || !this.plan?.segments.length) return;
    this.scrubbing=false;
    this.audio ??= new AudioContext(); void this.audio.resume().catch(() => {});
    for (const d of this.pool) {
      if (d.source) continue;
      d.source=this.audio.createMediaElementSource(d.video); d.gain=this.audio.createGain();
      d.gain.gain.value=0; d.source.connect(d.gain); d.gain.connect(this.audio.destination); d.video.muted=false;
    }
    this.connectMusic();
    if (this.time>=this.plan.durationMs) { this.time=0; this.alignMusic=true; }
    this.error=null; this.running=true; this.last=performance.now(); this.queue(); this.emit(true);
  }

  pause() {
    this.running=false; this.buffering=false; this.stopPlayers(); this.emit(true);
  }

  seek(ms: number) {
    if (!this.plan || !Number.isFinite(ms) || this.disposed) return;
    for (const voice of this.voices.values()) voice.align = true;
    this.alignMusic=true;this.scrubbing=false;this.time=clamp(ms,0,this.plan.durationMs); this.last=performance.now();
    this.draw(this.time,this.running); this.queue(); this.emit(true);
  }

  /** Scrub only the proposed source boundary. Keep the committed transport position. */
  scrub(slotId: string, sourceMs: number) {
    if (!this.plan || this.disposed || !Number.isFinite(sourceMs)) return;
    this.pause(); this.scrubbing=true; cancelAnimationFrame(this.frame); this.frame=0;
    const s=this.plan.segments.find(segment=>segment.slotId===slotId); if (!s) return;
    const d=this.pool[2]; this.bind(d,s,clamp(sourceMs,0,Math.max(s.outMs-1,0))/1000);
    const generation=this.generation; const expected=d.key;
    const paint=()=>{if (!this.disposed && this.scrubbing && this.generation===generation && d.key===expected && d.video.readyState>=2 && !d.video.seeking) {
      this.ctx.fillStyle="black";this.ctx.fillRect(0,0,this.canvas.width,this.canvas.height);this.paint(this.ctx,d.video,d.video.videoWidth,d.video.videoHeight);
    }};
    d.video.onseeked=paint; d.video.onloadeddata=paint; paint();
  }

  private slots(ms: number) {
    if (!this.plan) return [];
    const position=Math.min(ms,Math.max(0,this.plan.durationMs-.001));
    return this.plan.segments.filter(s=>s.startMs<=position && position<end(s));
  }
  private state(): PlaybackState {
    const slots=this.slots(this.time), active=slots[slots.length-1];
    return {playheadMs:Math.round(this.time),activeSlotId:active?.slotId??null,isPlaying:this.running,buffering:this.buffering,error:this.error};
  }
  private emit(force=false) {
    const now=performance.now(); if (!force && now-this.emitted<1000/30) return;
    this.emitted=now; const state=this.state(); this.listeners.forEach(listener=>listener(state));
  }
  private queue() {if (!this.frame && !this.disposed && !this.scrubbing) this.frame=requestAnimationFrame(this.tick);}
  private tick = (now:number) => {
    this.frame=0; if (!this.plan || this.disposed) return;
    const next=this.running&&!this.buffering ? Math.min(this.plan.durationMs,this.time+Math.max(0,now-this.last)*this.transportRate) : this.time;
    this.last=now; const ready=this.draw(next,this.running); this.buffering=!ready&&!this.error;
    this.time=next;
    const terminal=this.time>=this.plan.durationMs || this.error!==null;
    if (terminal) {this.running=false;this.buffering=false;this.stopPlayers();}
    this.emit(terminal); if (this.running || this.buffering) this.queue();
  };
  private stopPlayers() {
    this.music?.pause();
    if (this.audio) this.duckGain?.gain.cancelScheduledValues(this.audio.currentTime);
    for (const player of this.voices.values()) player.element.pause();
    for (const d of this.pool) {d.video.pause();d.playing=false;if(d.gain)d.gain.gain.value=0;}
  }
  private releaseVoice(player: VoicePlayer) {
    this.voices.delete(player.clip.id);
    const el = player.element;
    el.onloadeddata = el.onloadedmetadata = el.onseeked = el.onerror = null;
    el.pause();
    player.source?.disconnect();
    player.gain?.disconnect();
    el.removeAttribute("src");
    el.load();
  }

  private voicePlayer(clip: PlaybackVoiceClip) {
    const existing = this.voices.get(clip.id);
    if (existing) return existing;
    const element = document.createElement("audio");
    const player: VoicePlayer = { clip, element, align: true };
    this.voices.set(clip.id, player);
    element.crossOrigin = "anonymous";
    element.preload = "auto";
    element.muted = true;
    element.onloadeddata = element.onloadedmetadata = element.onseeked = () => this.queue();
    element.onerror = () => this.failVoice(player);
    element.src = this.mediaUrl(clip.path, clip.version);
    element.load();
    return player;
  }

  private failVoice(player: VoicePlayer) {
    if (this.voices.get(player.clip.id) !== player) return;
    this.failedVoices.add(player.clip.id);
    this.releaseVoice(player);
    this.queue();
  }

  private prepareVoices(ms: number, play: boolean) {
    const usable: PlaybackVoiceClip[] = [];
    for (const player of this.voices.values()) {
      if (ms < player.clip.startMs - 1500 || ms >= voiceEnd(player.clip) + duckRampMs) this.releaseVoice(player);
    }
    for (const clip of this.plan?.voiceClips ?? []) {
      const endMs = voiceEnd(clip);
      if (this.failedVoices.has(clip.id) || ms < clip.startMs - 1500 || ms >= endMs + duckRampMs) continue;
      const player = this.voicePlayer(clip), el = player.element;
      if (this.audio && !player.source) {
        player.source = this.audio.createMediaElementSource(el);
        player.gain = this.audio.createGain();
        player.gain.gain.value = clip.volume;
        player.source.connect(player.gain);
        player.gain.connect(this.audio.destination);
        el.muted = false;
      }
      const active = clip.startMs <= ms && ms < endMs;
      if (!active || !play) el.pause();
      if (el.readyState < 1 || el.error) continue;
      el.playbackRate = this.transportRate;
      if (ms < endMs && !el.seeking) {
        const source = (clip.inMs + Math.max(0, ms - clip.startMs)) / 1000;
        const tolerance = player.align || !play ? .005 : .12;
        if (Math.abs(el.currentTime - source) > tolerance) el.currentTime = source;
        player.align = false;
      }
      if (el.readyState < 2 || el.seeking) continue;
      usable.push(clip);
      if (active && play && el.paused && !el.ended) void el.play().catch(error => {
        if (error?.name !== "AbortError") this.failVoice(player);
      });
    }
    this.applyDucking(ms, play, usable);
  }

  private applyDucking(ms: number, play: boolean, clips: PlaybackVoiceClip[]) {
    if (!this.duckGain || !this.audio) return;
    const param = this.duckGain.gain, now = this.audio.currentTime;
    const gainAt = (t: number) => clips.reduce((gain, clip) => Math.min(gain, voiceDuck(clip, t)), 1);
    param.cancelScheduledValues(now);
    param.setValueAtTime(gainAt(ms), now);
    if (!play || !clips.length) return;
    // Look one frame ahead, without crossing an envelope corner after a seek or rate change.
    let next = ms + 50 * this.transportRate;
    for (const clip of clips) {
      const endMs = voiceEnd(clip);
      for (const boundary of [clip.startMs, Math.min(endMs, clip.startMs + duckRampMs), endMs, endMs + duckRampMs]) {
        if (boundary > ms) next = Math.min(next, boundary);
      }
    }
    param.linearRampToValueAtTime(gainAt(next), now + (next - ms) / this.transportRate / 1000);
  }
  private releaseMusic() {
    const element = this.music;
    if (!element) return;
    element.onloadedmetadata = element.onloadeddata = element.onseeked = element.onerror = null;
    element.pause();
    this.musicSource?.disconnect();
    this.musicGain?.disconnect();
    this.duckGain?.disconnect();
    this.duckGain = undefined;
    this.musicSource = undefined;
    this.musicGain = undefined;
    this.music = undefined;
    element.removeAttribute("src");
    element.load();
  }

  private loadMusic(track?: PlaybackBgm | null) {
    this.releaseMusic();
    if (!track || !track.path) return;
    const element = document.createElement("audio");
    this.music = element;
    this.musicCycle = -1;
    this.alignMusic = true;
    element.crossOrigin = "anonymous";
    element.preload = "auto";
    element.muted = true;
    element.onloadedmetadata = element.onloadeddata = element.onseeked = () => this.queue();
    element.onerror = () => {
      if (this.music !== element || this.disposed) return;
      this.error = "背景音乐无法解码，请检查原件和编码格式";
      this.queue();
    };
    element.src = this.mediaUrl(track.path, track.version);
    element.load();
    this.connectMusic();
  }

  private connectMusic() {
    if (!this.audio || !this.music || this.musicSource) return;
    this.musicSource = this.audio.createMediaElementSource(this.music);
    this.musicGain = this.audio.createGain();
    this.musicGain.gain.value = 0;
    this.musicSource.connect(this.musicGain);
    this.duckGain = this.audio.createGain();
    this.musicGain.connect(this.duckGain);
    this.duckGain.connect(this.audio.destination);
    this.music.muted = false;
  }

  /** Use the same source interval and whole-track envelope as the frozen export. */
  private prepareMusic(ms: number, play: boolean) {
    const track = this.plan?.bgm, element = this.music;
    if (!this.plan || !track || !element) return true;
    const span = track.durationMs - track.offsetMs;
    const endMs = track.loop ? this.plan.durationMs : Math.min(this.plan.durationMs, span);
    if (span <= 0 || ms >= endMs) {
      element.pause();
      if (this.musicGain) this.musicGain.gain.value = 0;
      return true;
    }
    if (element.error) {
      this.error = "背景音乐无法解码，请检查原件和编码格式";
      return false;
    }
    if (element.readyState < 1 || element.seeking) return false;
    const cycle = Math.floor(ms / span);
    const seconds = (track.offsetMs + ms % span) / 1000;
    const tolerance = !this.alignMusic && play && !element.paused ? .12 : .005;
    if ((this.musicCycle !== cycle || Math.abs(element.currentTime - seconds) > tolerance) &&
        Math.abs(element.currentTime - seconds) > .001) {
      element.currentTime = seconds;
    }
    this.musicCycle = cycle;
    this.alignMusic = false;
    element.playbackRate = this.transportRate;
    if (element.seeking || element.readyState < 2) return false;
    const fadeIn = track.fadeInMs ? clamp(ms / Math.min(track.fadeInMs, endMs), 0, 1) : 1;
    const fadeOut = track.fadeOutMs ? clamp((endMs - ms) / Math.min(track.fadeOutMs, endMs), 0, 1) : 1;
    if (this.musicGain) this.musicGain.gain.value = track.volume * fadeIn * fadeOut;
    if (play && element.paused) {
      void element.play().catch(error => {
        if (this.music !== element || !this.running || error?.name === "AbortError") return;
        this.error = "背景音乐未能播放，请重试";
        this.queue();
      });
    }
    return true;
  }
  private key(s: PlaybackSegment) {return JSON.stringify([s.slotId,s.path,s.version]);}
  private bind(d: Decoder, s: PlaybackSegment, seconds: number) {
    if (!s.path) return;
    const key=this.key(s);
    if (d.key!==key) {
      d.video.pause(); d.playing=false; d.key=key; d.pendingSeek=seconds;
      d.video.onloadeddata=null; d.video.onseeked=null;
      d.video.onloadedmetadata=()=>{if(d.key===key && d.pendingSeek!==null){d.video.currentTime=d.pendingSeek;d.pendingSeek=null;}this.queue();};
      d.video.onerror=()=>{if(d.key!==key||this.disposed)return;this.error="镜头无法解码，请检查原件和编码格式";this.queue();};
      d.video.src=this.mediaUrl(s.path,s.version);d.video.load();
    } else if (d.video.readyState>=1&&!d.video.seeking && Math.abs(d.video.currentTime-seconds)>(d.playing ? .15 : .025)) {
      d.video.currentTime=seconds;
    } else if (d.video.readyState<1) d.pendingSeek=seconds;
    d.video.playbackRate=s.speed*this.transportRate;
  }
  private paint(ctx: CanvasRenderingContext2D, image: CanvasImageSource, w: number, h: number) {
    if (!w || !h) return;
    const scale=Math.min(this.canvas.width/w,this.canvas.height/h),width=w*scale,height=h*scale;
    ctx.drawImage(image,(this.canvas.width-width)/2,(this.canvas.height-height)/2,width,height);
  }
  private placeholder(ctx: CanvasRenderingContext2D, s: PlaybackSegment) {
    ctx.fillStyle="#252a2e"; ctx.fillRect(0,0,this.canvas.width,this.canvas.height);
    if (s.posterPath) {
      const url=this.mediaUrl(s.posterPath,s.version); let image=this.posters.get(url);
      if (!image) {image=new Image();image.crossOrigin="anonymous";image.onload=()=>this.queue();image.src=url;this.posters.set(url,image);}
      if (image.complete&&image.naturalWidth) {this.paint(ctx,image,image.naturalWidth,image.naturalHeight);return;}
    }
    ctx.fillStyle="#d8dfe3";ctx.textAlign="center";ctx.textBaseline="middle";
    ctx.font=Math.max(14,Math.round(this.canvas.height/19))+"px sans-serif";
    ctx.fillText(s.title||"待生成镜头",this.canvas.width/2,this.canvas.height/2,this.canvas.width*.9);
  }
  private draw(ms: number, play: boolean) {
    const plan=this.plan;if (!plan)return false;
    const visible=this.slots(ms), mapped=new Map<PlaybackSegment,Decoder>(),wanted=new Set(visible.filter(s=>s.path).map(s=>this.key(s)));
    const players=this.pool.slice(0,2);
    for (const s of visible) {
      if (!s.path) continue;
      const d=players.find(p=>p.key===this.key(s))??players.find(p=>!wanted.has(p.key));
      if (!d)return false;
      if (d.key===this.key(s) && d.video.error) {
        this.error="镜头无法解码，请检查原件和编码格式";
        return false;
      }
      this.bind(d,s,clamp(s.inMs+(ms-s.startMs)*s.speed,s.inMs,Math.max(s.inMs,s.outMs-1))/1000);mapped.set(s,d);
    }
    for(const d of players) if(![...mapped.values()].includes(d)){d.video.pause();d.playing=false;if(d.gain)d.gain.gain.value=0;}
    const videoReady = [...mapped.values()].every(d => !d.video.seeking && d.video.readyState >= 2 && d.pendingSeek === null);
    const musicReady = this.prepareMusic(ms, play && videoReady);
    this.prepareVoices(ms, play && videoReady && musicReady);
    if (!videoReady || !musicReady) { this.stopPlayers(); return false; }
    this.ctx.globalAlpha=1;this.ctx.fillStyle="#000";this.ctx.fillRect(0,0,this.canvas.width,this.canvas.height);
    const mix=visible.length===2?clamp((ms-visible[1].startMs)/Math.max(1,visible[0].overlapNextMs),0,1):0;
    visible.forEach((s,index)=>{
      const d=mapped.get(s),alpha=index===1?mix:1;
      // Blend each fully letterboxed source exactly once, including placeholders.
      const target=index===1?this.layer.getContext("2d")!:this.ctx;
      target.fillStyle="#000";target.fillRect(0,0,this.canvas.width,this.canvas.height);
      if(d)this.paint(target,d.video,d.video.videoWidth,d.video.videoHeight);else this.placeholder(target,s);
      if(index===1){this.ctx.globalAlpha=alpha;this.ctx.drawImage(this.layer,0,0);this.ctx.globalAlpha=1;}
      if(!d)return;
      const sequenceIndex=plan.segments.indexOf(s), prev=plan.segments[sequenceIndex-1], local=ms-s.startMs;
      const fadeIn=s.fadeInMs?clamp(local/s.fadeInMs,0,1):1;
      const fadeOut=s.fadeOutMs?clamp((end(s)-ms)/s.fadeOutMs,0,1):1;
      const hardIn=prev&&!prev.overlapNextMs?clamp(local/12,0,1):1,hardOut=sequenceIndex+1<plan.segments.length&&!s.overlapNextMs?clamp((end(s)-ms)/12,0,1):1;
      if(d.gain) d.gain.gain.value=s.gain*fadeIn*fadeOut*hardIn*hardOut*(visible.length===2?(index?mix:1-mix):1);
      if(play&&!d.playing){d.playing=true;const gen=this.generation,key=d.key;void d.video.play().catch(()=>{if(gen===this.generation&&d.key===key&&this.running&&d.playing){this.error="播放未能启动，请重试";this.queue();}});}
    });
    const tail=visible[visible.length-1];const next=tail&&plan.segments[plan.segments.indexOf(tail)+1];
    if(next?.path && next.startMs-ms<=1500 && !wanted.has(this.key(next))) {
      const standby=players.find(d=>!wanted.has(d.key)); if(standby)this.bind(standby,next,next.inMs/1000);
    }
    return true;
  }
  dispose() {
    if(this.disposed)return;this.disposed=true;this.generation++;this.pause();cancelAnimationFrame(this.frame);clearTimeout(this.idleTimer);
    document.removeEventListener("visibilitychange",this.onVisibility);
    for(const d of this.pool){d.video.onloadedmetadata=null;d.video.onloadeddata=null;d.video.onseeked=null;d.video.onerror=null;d.source?.disconnect();d.gain?.disconnect();d.video.removeAttribute("src");d.video.load();}
    this.releaseMusic();
    for (const player of this.voices.values()) this.releaseVoice(player);
    this.failedVoices.clear();
    if(this.audio)void this.audio.close().catch(()=>{});this.posters.clear();this.listeners.clear();this.plan=null;
  }
}
