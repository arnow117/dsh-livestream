import React, { useEffect, useRef, useState } from 'react';
import type { WorkbenchView } from '../shared/workbench';

interface VoiceEntry { id: string; name: string }
interface RecordedAudio { file: File; duration: number }
type RecordingState = 'idle' | 'requesting' | 'recording' | 'converting';
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_SECONDS = 60;
/** 上传受限（直播台操作在途或原操作未决）时，轮询宿主状态让草稿在上传恢复后可直接使用 */
const UPLOAD_WAIT_POLL_MS = 4_000;

// Decode the browser's recording locally and write a standard mono 16-bit PCM WAV.
async function toWav(blob: Blob): Promise<RecordedAudio> {
  const context = new AudioContext();
  try {
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.min(audio.length, Math.floor(audio.sampleRate * MAX_SECONDS));
    const duration = frames / audio.sampleRate;
    if (duration < 1) throw new Error('录音太短，请录制至少 1 秒');
    const size = 44 + frames * 2;
    if (size > MAX_BYTES) throw new Error('录音转换后超过 20 MiB，请缩短录音');
    const buffer = new ArrayBuffer(size);
    const data = new DataView(buffer);
    const write = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) data.setUint8(offset + i, text.charCodeAt(i)); };
    write(0, 'RIFF'); data.setUint32(4, size - 8, true); write(8, 'WAVE'); write(12, 'fmt ');
    data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
    data.setUint32(24, audio.sampleRate, true); data.setUint32(28, audio.sampleRate * 2, true);
    data.setUint16(32, 2, true); data.setUint16(34, 16, true); write(36, 'data'); data.setUint32(40, frames * 2, true);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
    for (let i = 0; i < frames; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] / channels.length;
      sample = Math.max(-1, Math.min(1, sample));
      data.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    return { file: new File([buffer], '我的录音.wav', { type: 'audio/wav' }), duration };
  } finally { await context.close(); }
}

export function PersonalVoicePanel({ view, refresh, disabled, workbenchBusy }: { view: WorkbenchView; refresh: () => Promise<void>; disabled: boolean; workbenchBusy: boolean }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [name, setName] = useState('');
  const [recordedAudio, setRecordedAudio] = useState<RecordedAudio | null>(null);
  const [draft, setDraft] = useState<VoiceEntry | null>(null);
  const [audioUrl, setAudioUrl] = useState('');
  const [voiceRevision, setVoiceRevision] = useState<number | null>(null);
  const [recording, setRecording] = useState<RecordingState>('idle');
  const [seconds, setSeconds] = useState(0);
  const generation = useRef(0);
  const inputVersion = useRef(0);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const refreshingRef = useRef(false);
  const clearResources = () => {
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null;
    const activeRecorder = recorder.current;
    recorder.current = null;
    if (activeRecorder && activeRecorder.state !== 'inactive') {
      activeRecorder.ondataavailable = null; activeRecorder.onstop = null; activeRecorder.onerror = null;
      activeRecorder.stop();
    }
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  };
  const cancelRecording = () => {
    generation.current++;
    clearResources();
    setRecording('idle'); setSeconds(0);
  };
  useEffect(() => { let live = true; void fetch('/api/dsh-livestream/operations').then((response) => response.json()).then((result) => { if (live && Number.isSafeInteger(result.voice?.revision)) setVoiceRevision(result.voice.revision); }).catch(() => { if (live) setMessage('读取音色版本失败，请刷新后重试'); }); return () => { live = false; }; }, []);
  useEffect(() => () => { if (audioUrl) URL.revokeObjectURL(audioUrl); }, [audioUrl]);
  useEffect(() => { if (disabled) cancelRecording(); }, [disabled]);
  useEffect(() => () => { generation.current++; inputVersion.current++; clearResources(); }, []);

  const startRecording = async () => {
    if (disabled || busy || recording !== 'idle') return;
    inputVersion.current++;
    setDraft(null); setAudioUrl(''); setRecordedAudio(null);
    setMessage(''); setSeconds(0); setRecording('requesting');
    const current = ++generation.current;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' || typeof AudioContext === 'undefined') throw new Error('当前浏览器不支持录音，请用 Chrome 打开此页面。');
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current !== generation.current) { acquired.getTracks().forEach((track) => track.stop()); return; }
      stream.current = acquired;
      const instance = new MediaRecorder(acquired);
      recorder.current = instance;
      const chunks: Blob[] = [];
      let recordedBytes = 0;
      let started = 0;
      instance.ondataavailable = (event) => {
        if (current !== generation.current) return;
        if (event.data.size) { chunks.push(event.data); recordedBytes += event.data.size; }
        if (recordedBytes > MAX_BYTES) {
          cancelRecording(); setMessage('录音超过 20 MiB，请缩短录音。');
        } else if (started && performance.now() - started >= MAX_SECONDS * 1000 && instance.state !== 'inactive') finishRecording(instance);
      };
      instance.onerror = () => {
        if (current !== generation.current) return;
        cancelRecording(); setMessage('录音失败，请检查麦克风后重试。');
      };
      instance.onstop = () => {
        if (current !== generation.current) return;
        clearResources();
        setRecording('converting');
        void (async () => {
          try {
            const result = await toWav(new Blob(chunks, { type: instance.mimeType }));
            if (current !== generation.current) return;
            setRecordedAudio(result); setRecording('idle');
          } catch (error) {
            if (current !== generation.current) return;
            setRecording('idle'); setMessage((error as Error).message || '录音转换失败，请重新录音。');
          }
        })();
      };
      acquired.getAudioTracks().forEach((track) => { track.onended = () => {
        if (current !== generation.current || recorder.current !== instance) return;
        cancelRecording(); setMessage('麦克风已断开，重新连接后再录音。');
      }; });
      started = performance.now();
      instance.start(1000); setRecording('recording');
      timer.current = setInterval(() => {
        const elapsed = (performance.now() - started) / 1000;
        setSeconds(Math.min(MAX_SECONDS, Math.floor(elapsed)));
        if (elapsed >= MAX_SECONDS) finishRecording(instance);
      }, 250);
    } catch (error) {
      if (current !== generation.current) return;
      cancelRecording();
      const failure = error as Error;
      setMessage(failure.name === 'NotAllowedError' || failure.name === 'SecurityError' ? '请在浏览器中允许访问麦克风，再点「开始录音」。' : failure.message || '无法启动麦克风，请检查设备后重试。');
    }
  };
  const finishRecording = (instance = recorder.current) => {
    if (!instance || instance.state === 'inactive') return;
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null; recorder.current = null;
    setRecording('converting');
    instance.stop();
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  };
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setMessage('');
    try { await operation(); await refresh(); }
    catch (error) { setMessage((error as Error).message || '操作失败'); }
    finally { setBusy(false); }
  };
  const request = async (path: string, body: unknown) => {
    const response = await fetch(`/api/dsh-livestream/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    if (!response.ok || result.ok === false) throw new Error(result.error || `HTTP ${response.status}`);
    return result;
  };
  // 本页直接启动专属语音服务（只起服务：不连弹幕、不开播）。宿主仍按原规则拒绝
  // 未决原操作或收尾中的启动，失败原因原样显示；成功后 run() 会刷新视图，上传随即恢复。
  const startVoice = () => void run(async () => {
    await request('workbench', { action: 'prepare-voice' });
    setMessage('语音服务已启动，可直接上传这份录音。');
  });
  const locked = disabled || busy;
  // 上传走宿主原工作台合同：语音服务未运行或原操作未决时宿主会直接拒绝（502）。
  // 此刻会受限就先禁用上传并说明可操作的原因与恢复入口，不让主人点出必然失败的动作；
  // 录音与转换是本机动作，不受语音准备影响。草稿保留在本页，服务可在同页启动，
  // 原操作结算后自动恢复，都不需要重录或离开本页（离开会丢这份录音）。
  const voiceRunning = view.services.voice.state === 'running';
  const operationsPending = view.operations.length > 0;
  const uploadHold = workbenchBusy
    ? '直播台操作正在进行，请稍候；完成后可直接上传这份录音。'
    : !voiceRunning
      ? '语音服务未运行：点下方「启动语音服务」，完成后可直接上传这份录音。'
      : operationsPending
        ? '存在未确认的原操作（声音检查可能还在进行），上传暂时不可用：请等候完成后再上传这份录音；进度可在直播台的「安装、资源与原操作详情」查看。'
        : null;
  const waitingForUpload = recordedAudio !== null && uploadHold !== null;
  useEffect(() => {
    if (!waitingForUpload) return;
    const timer = setInterval(() => {
      // 上一轮未返回就不叠加；卸载后随清理一并停止，不向已离页回写。
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      void refreshRef.current().catch(() => {}).finally(() => { refreshingRef.current = false; });
    }, UPLOAD_WAIT_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingForUpload]);
  return <section className="dl-voice-library" aria-labelledby="voice-library-title">
    <h2 id="voice-library-title">我的音色</h2>
    <p>仅使用本人授权的录音；试听只在此播放，不进入直播舞台。</p>
    <label>音色名称<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
    <div className="dl-voice-recording">
      <strong>现场录制</strong>
      <p>像在直播间接一条弹幕，读约 15～25 秒。录音支持 1～60 秒，录制和转换在本机完成。</p>
      <blockquote>大家好，欢迎来到直播间！刚看到有朋友问，这只蓝杯能装多少呀？来，听这个数字……三百五十毫升！你平时喝水喜欢小口慢喝，还是一口气喝半杯？评论里告诉我，我看看哪一派人多！</blockquote>
      <p className="dl-hint">开头带点笑意，问句轻轻抬音。「听这个数字」后停半拍，把「三百五十毫升」放慢、加重。最后一句像在等观众回弹幕，自然收回来。</p>
      <div className="dl-row">
        <button disabled={locked || recording !== 'idle'} onClick={() => void startRecording()}>开始录音</button>
        <button disabled={recording !== 'recording'} onClick={() => finishRecording()}>结束录音</button>
        <button disabled={recording === 'idle'} onClick={() => { cancelRecording(); setMessage('已取消录音。'); }}>取消录音</button>
      </div>
      {recording !== 'idle' && <p role={recording === 'recording' ? undefined : 'status'}>{recording === 'requesting' ? '正在等待麦克风授权…' : recording === 'recording' ? `正在录音 ${seconds} / 60 秒` : '正在本地转换录音…'}</p>}
      {recordedAudio && <>
        <p aria-live="polite">录音已完成（{recordedAudio.duration.toFixed(1)} 秒，WAV）{!name.trim() && '。填写上方的音色名称后即可上传。'}</p>
        {uploadHold && <p className="dl-hint">{uploadHold}</p>}
        {!voiceRunning && <div className="dl-row">
          <button disabled={locked || workbenchBusy} onClick={startVoice}>启动语音服务</button>
        </div>}
        <div className="dl-row">
          <button disabled={locked || recording !== 'idle' || !name.trim() || uploadHold !== null} onClick={() => void run(async () => {
            const version = inputVersion.current;
            const response = await fetch(`/api/dsh-livestream/voices/upload?name=${encodeURIComponent(name.trim())}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: await recordedAudio.file.arrayBuffer() });
            const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
            if (version !== inputVersion.current) return;
            if (!response.ok || result.ok === false) throw new Error(result.error || '上传失败');
            setDraft(result.voice);
            setMessage('录音已上传为草稿，可私有试听并保存。');
          })}>上传录音</button>
        </div>
      </>}
    </div>
    <div className="dl-row">
      <button disabled={locked || recording !== 'idle' || !draft} onClick={() => void run(async () => {
        const version = inputVersion.current;
        const response = await fetch('/api/dsh-livestream/voices/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ voiceId: draft?.id, text: '语音已就绪。' }) });
        if (!response.ok) throw new Error('试听失败，请检查语音服务');
        const blob = await response.blob();
        if (version === inputVersion.current) setAudioUrl(URL.createObjectURL(blob));
      })}>私有试听</button>
      <button disabled={locked || recording !== 'idle' || !draft || !name.trim()} onClick={() => void run(async () => {
        const version = inputVersion.current;
        await request('voices/save', { voiceId: draft?.id, name }); if (version === inputVersion.current) { setDraft(null); setMessage('音色已保存。'); }
      })}>保存音色</button>
    </div>
    {audioUrl && <audio controls src={audioUrl} />}
    {message && <p role="status">{message}</p>}
    <h3>音色库</h3>
    {view.voices.map((voice) => <p key={voice.id}>{voice.name} {voice.applied ? '（已应用）' : <button disabled={locked || voiceRevision === null} onClick={() => void run(async () => { const result = await request('operations', { domain: 'voice', expectedRevision: voiceRevision, id: voice.id }); setVoiceRevision(result.voice.revision); })}>应用</button>}</p>)}
  </section>;
}
