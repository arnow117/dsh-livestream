/**
 * 分层骨骼动画渲染器：rig.json 的层各是一张图，每帧按动作轨迹算姿态，
 * 用 transform（translate/rotate/scaleX，枢轴在关节）写到 CSS 变量上——
 * 动的是头盔、肩甲、大小臂这些部件，不是整张图平移缩放。
 *
 * 资产加载或解析失败 → onFailed 让上层回退 clips 渲染器
 * （character.json 里的 webm 循环是原版基线，旧构建不认识 puppet 字段也照走它）。
 * 动作切换按 director 的 blendMs 在两帧姿态间线性混合，打断不跳变。
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CharacterManifest } from './protocol';
import { assetUrl, getState, subscribe, type StageState } from './store';
import { blendPose, parseMotion, parseRig, poseOf, puppetScale, type MotionDef, type Pose, type PuppetLayer, type PuppetRig } from './puppetRig';
import { advanceIfDue, decideMotion, type DirectorInputs, type PuppetDirectorState } from './puppetDirector';

function useStageState(): StageState {
  return useSyncExternalStore(subscribe, getState);
}

/** 原生像素值 → 渲染盒投影：层盒坐标按 CSS 变量系数缩放（跟随槽位摆位的实际盒宽） */
const projectedPx = (v: number): string => `calc(${v}px * var(--ls-puppet-s, 1))`;

/** 把一帧姿态写到层元素的 CSS 变量上；tx/ty 是框内原生像素，按投影系数一起缩放（rot/sx 不受盒宽影响） */
export function writePoseVars(el: HTMLElement, pose: Pose[string] | undefined, s: number): void {
  el.style.setProperty('--rot', `${(pose?.rot ?? 0).toFixed(3)}deg`);
  el.style.setProperty('--tx', `${((pose?.tx ?? 0) * s).toFixed(2)}px`);
  el.style.setProperty('--ty', `${((pose?.ty ?? 0) * s).toFixed(2)}px`);
  el.style.setProperty('--sx', `${(pose?.sx ?? 1).toFixed(4)}`);
}

/** 层盒样式：rig 原生坐标经 `--ls-puppet-s` 投影进渲染盒（变量未就绪时按 1 兜底） */
function layerBoxStyle(layer: PuppetLayer): React.CSSProperties {
  return {
    left: projectedPx(layer.x),
    top: projectedPx(layer.y),
    width: projectedPx(layer.w),
    height: projectedPx(layer.h),
    zIndex: layer.z,
    transformOrigin: `${projectedPx(layer.pivot[0])} ${projectedPx(layer.pivot[1])}`,
  };
}

/** 并行取齐 rig + 全部动作文件；任何一个坏/缺都判 null（上层回退 clips） */
function usePuppetAssets(character: CharacterManifest, puppet: NonNullable<CharacterManifest['puppet']>): { state: 'loading' } | { state: 'failed' } | { state: 'ok'; rig: PuppetRig; motions: Record<string, MotionDef> } {
  const motionsKey = Object.entries(puppet.motions).map(([n, f]) => `${n}:${f}`).join('|');
  const [assets, setAssets] = useState<{ state: 'loading' } | { state: 'failed' } | { state: 'ok'; rig: PuppetRig; motions: Record<string, MotionDef> }>({ state: 'loading' });
  useEffect(() => {
    let cancelled = false;
    setAssets({ state: 'loading' });
    const load = async () => {
      const fetchJson = async (file: string): Promise<unknown> => {
        const res = await fetch(assetUrl('characters', character.id, file));
        if (!res.ok) throw new Error(`${file}: ${res.status}`);
        return res.json();
      };
      try {
        const rig = parseRig(await fetchJson(puppet.rig));
        if (!rig) throw new Error('rig invalid');
        const entries = await Promise.all(Object.entries(puppet.motions).map(async ([name, file]) => {
          const motion = parseMotion(await fetchJson(file));
          if (!motion) throw new Error(`motion ${name} invalid`);
          return [name, motion] as const;
        }));
        if (!cancelled) setAssets({ state: 'ok', rig, motions: Object.fromEntries(entries) });
      } catch {
        if (!cancelled) setAssets({ state: 'failed' });
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [character.id, puppet.rig, motionsKey]);
  return assets;
}

export function PuppetCharacter({ character, onFailed }: { character: CharacterManifest; onFailed?: () => void }) {
  const puppet = character.puppet!;
  const { line: said, reaction } = useStageState();
  // 嘉宾在说话时她不动嘴（和 clips 渲染器同一规则）
  const line = said?.speaker ? null : said;
  const assets = usePuppetAssets(character, puppet);
  const [reportedFailure, setReportedFailure] = useState(false);

  const layerRefs = useRef<Map<string, HTMLElement>>(new Map());
  const puppetRef = useRef<HTMLDivElement | null>(null);
  const scaleRef = useRef(1);
  const directorRef = useRef<PuppetDirectorState | null>(null);
  const [director, setDirector] = useState<PuppetDirectorState | null>(null);
  const blendFrom = useRef<Pose>({});
  const prevPose = useRef<Pose>({});
  const prevMotion = useRef<string | null>(null);

  const rig = assets.state === 'ok' ? assets.rig : null;
  const motions = assets.state === 'ok' ? assets.motions : null;
  const loadFailed = assets.state === 'failed';

  // 资产判定失败：标记并通知上层回退（副作用放 effect，不在渲染期调）
  useEffect(() => {
    if (!loadFailed || reportedFailure) return;
    setReportedFailure(true);
    onFailed?.();
  }, [loadFailed, reportedFailure, onFailed]);

  // 原生画布 → 渲染盒的等比投影系数：rig 坐标是框内原生像素，渲染盒宽由槽位摆位决定
  // （聊天/小窗/舞台设计覆盖各不同）。系数写进 `.ls-puppet` 的 CSS 变量供层盒 calc 使用，
  // 动作位移在渲染循环里按 scaleRef 同倍缩放。clientWidth 是布局宽，不受祖先 transform
  // 影响（舞台整体缩放、小窗 scale 都不干扰）；ResizeObserver 跟随模式切换/窗口变化重算。
  useLayoutEffect(() => {
    const el = puppetRef.current;
    if (!el || !rig) return;
    const apply = () => {
      const s = puppetScale(el.clientWidth, rig.canvas[0]);
      if (s === null) return;
      scaleRef.current = s;
      el.style.setProperty('--ls-puppet-s', `${s}`);
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rig]);

  const directorInputs = useMemo<DirectorInputs | null>(() => {
    if (!motions || !Object.keys(motions).length) return null;
    return {
      line: line ? { id: line.id, durationMs: line.durationMs, speaker: said?.speaker } : null,
      reaction,
      reactionMotions: puppet.reactions ?? {},
      available: new Set(Object.keys(motions)),
      idle: puppet.idle,
      intro: puppet.intro,
      settle: puppet.settle,
      talkShort: puppet.talk.short,
      talkLong: puppet.talk.long,
      longMs: puppet.talk.longMs,
      durations: Object.fromEntries(Object.entries(motions).map(([n, m]) => [n, m.loop ? 0 : m.duration])),
    };
  }, [motions, line?.id, line?.durationMs, said?.speaker, reaction?.key, puppet]);

  // 输入变化 → 决策（纯函数 + ref 镜像；同一句返回同一对象，setState 自动 bail out）
  useEffect(() => {
    if (!directorInputs) return;
    const next = decideMotion(directorRef.current, directorInputs, performance.now());
    if (next !== directorRef.current) {
      directorRef.current = next;
      setDirector(next);
    }
  }, [directorInputs]);

  const seq = director?.seq ?? 0;
  const motionName = director?.motion;
  const startedAt = director?.startedAt ?? 0;
  const blendMs = director?.blendMs ?? 0;

  // 一次性动作播完自动接续（intro→说话、settle→duty、反应→duty）
  useEffect(() => {
    if (!directorInputs || !director?.autoNext) return;
    const duration = directorInputs.durations[director.motion] ?? 0;
    const left = Math.max(0, duration - (performance.now() - director.startedAt)) + 16;
    const timer = setTimeout(() => {
      const next = advanceIfDue(directorRef.current!, directorInputs, performance.now());
      if (next) {
        directorRef.current = next;
        setDirector(next);
      }
    }, left);
    return () => clearTimeout(timer);
  }, [seq, directorInputs]);

  // 切换动作那一刻记下当前姿态，作为混合起点
  useEffect(() => {
    if (!director) return;
    if (prevMotion.current !== director.motion) {
      blendFrom.current = prevPose.current;
      prevMotion.current = director.motion;
    }
  }, [seq]);

  // 渲染循环：采样当前动作姿态（切换后 blendMs 内线性混合），写 CSS 变量
  useEffect(() => {
    if (!rig || !motions || !motionName) return;
    const motion = motions[motionName] ?? motions[puppet.idle];
    if (!motion) return;
    let raf = 0;
    const tick = () => {
      const now = performance.now();
      const target = poseOf(motion, now - startedAt);
      const f = blendMs > 0 ? Math.min(1, (now - startedAt) / blendMs) : 1;
      const pose = f >= 1 ? target : blendPose(blendFrom.current, target, f);
      prevPose.current = pose;
      for (const layer of rig.layers) {
        if (layer.static) continue;
        const el = layerRefs.current.get(layer.id);
        if (!el) continue;
        writePoseVars(el, pose[layer.id], scaleRef.current);
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [rig, motions, motionName, startedAt, blendMs, seq, puppet.idle]);

  if (loadFailed) return null;

  const [w, h] = puppet.size;
  const mood = line?.mood || undefined;
  return (
    <div className={`ls-character${line ? ' ls-speaking' : ''}`} data-mood={mood} style={{ aspectRatio: `${w} / ${h}` }}>
      {/* 光圈和脚垫：与 clips/立绘渲染器同一个 Halo（这里内联以免环依赖） */}
      <div className="ls-aura" />
      <div className="ls-pedestal"><i /><i /><i /></div>
      <div className="ls-puppet" ref={puppetRef}>
        {(rig?.layers ?? []).map((layer) => (
          <img
            key={layer.id}
            className="ls-puppet-layer"
            src={assetUrl('characters', character.id, layer.file)}
            alt=""
            draggable={false}
            ref={(el) => { if (el) layerRefs.current.set(layer.id, el); else layerRefs.current.delete(layer.id); }}
            style={layerBoxStyle(layer)}
          />
        ))}
      </div>
    </div>
  );
}
