import React, { useEffect, useRef, useState } from 'react';

export function RehearsalPanel() {
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ answer: string; url: string } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const audioUrl = useRef<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const clearAudio = () => {
    audio.current?.pause();
    if (audioUrl.current) URL.revokeObjectURL(audioUrl.current);
    audioUrl.current = null;
  };
  useEffect(() => () => { controller.current?.abort(); clearAudio(); }, []);
  const generate = async () => {
    if (controller.current || !question.trim() || [...question.trim()].length > 200) return;
    const current = new AbortController();
    controller.current = current;
    clearAudio(); setResult(null); setError(''); setBusy(true);
    try {
      const response = await fetch('/api/dsh-livestream/rehearsal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: question.trim() }), signal: current.signal,
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || '彩排生成失败，请重试');
      const bytes = Uint8Array.from(atob(data.audioBase64), (char) => char.charCodeAt(0));
      if (current.signal.aborted) return;
      const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
      audioUrl.current = url;
      setResult({ answer: data.answer, url });
    } catch (err) {
      if (!current.signal.aborted) setError(err instanceof Error ? err.message : '彩排生成失败，请重试');
    } finally {
      if (controller.current === current) { controller.current = null; if (!current.signal.aborted) setBusy(false); }
    }
  };
  return (
    <section className="dl-field dl-rehearsal" aria-labelledby="rehearsal-title">
      <h2 id="rehearsal-title">开播前彩排</h2>
      <p className="dl-hint">输入一条模拟观众问题，使用已保存的资料和当前应用的音色生成口播。无需连接房间。</p>
      <form onSubmit={(event) => { event.preventDefault(); void generate(); }} aria-busy={busy}>
        <label htmlFor="rehearsal-question">模拟观众问题</label>
        <div className="dl-row dl-rehearsal-row">
          <input id="rehearsal-question" value={question} disabled={busy} maxLength={400} placeholder="例如：蓝杯容量多少？" onChange={(event) => setQuestion(event.target.value)} />
          <button className="dl-btn dl-primary" type="submit" disabled={busy || !question.trim() || [...question.trim()].length > 200}>{busy ? '生成中…' : '生成彩排'}</button>
        </div>
      </form>
      {error && <p className="dl-error" role="alert">{error}</p>}
      {result && <div><p>{result.answer}</p><audio ref={audio} controls src={result.url}>浏览器不支持音频播放。</audio></div>}
    </section>
  );
}
