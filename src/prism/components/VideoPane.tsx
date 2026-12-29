import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  ExternalLink,
  FolderSearch,
  Music,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import {
  isTauriRuntime,
  openFileInSystem,
  pickSaveDocument,
  revealInExplorer,
  saveBinaryFile,
} from '@/api/client';
import { FileBadge } from '@/components/FileBadge';
import { useExternalFileWatch } from '@/hooks/useExternalFileWatch';
import {
  appendAssetVersion,
  buildAssetStreamUrl,
  formatFileSize,
} from '@/utils/pathUtils';

const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'm4a', 'ogg']);
const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const FRAME_STEP_SECONDS = 1 / 30;

export function formatMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.0';
  const totalSec = Math.floor(sec);
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  const tenths = Math.floor((sec - totalSec) * 10);
  return `${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}.${tenths}`;
}

export interface VideoPaneProps {
  filePath: string;
  slashPath: string;
  name: string;
  language?: string;
  sizeBytes?: number;
  assetBaseUrl: string;
  isActive?: boolean;
  externalCheckTick?: number;
}

export const VideoPane: React.FC<VideoPaneProps> = ({
  filePath,
  slashPath,
  name,
  language,
  sizeBytes,
  assetBaseUrl,
  isActive = true,
  externalCheckTick = 0,
}) => {
  const ext = useMemo(() => {
    const idx = name.lastIndexOf('.');
    return idx > 0 ? name.slice(idx + 1).toLowerCase() : (language || '').toLowerCase();
  }, [language, name]);
  const isAudio = AUDIO_EXTS.has(ext);
  const [reloadKey, setReloadKey] = useState(0);
  const [liveSizeBytes, setLiveSizeBytes] = useState<number | undefined>(sizeBytes);
  const streamUrl = useMemo(
    () => appendAssetVersion(buildAssetStreamUrl(assetBaseUrl, slashPath), reloadKey),
    [assetBaseUrl, reloadKey, slashPath]
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<number>(1);
  const [loop, setLoop] = useState<boolean>(true);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [snapshotNotice, setSnapshotNotice] = useState<string | null>(null);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setDimensions(null);
    setMediaError(null);
    setSnapshotNotice(null);
    setReloadKey(0);
    setLiveSizeBytes(sizeBytes);
  }, [filePath, sizeBytes]);

  useExternalFileWatch({
    filePath,
    enabled: true,
    isActive,
    externalCheckTick,
    debounceMs: 260,
    allowEmpty: false,
    onExternalChange: ({ modifiedMs, sizeBytes: nextSize }) => {
      setLiveSizeBytes(nextSize);
      setMediaError(null);
      setReloadKey((prev) => Math.max(prev + 1, modifiedMs || Date.now()));
      setSnapshotNotice('媒体文件已同步最新修改');
      window.setTimeout(() => setSnapshotNotice(null), 2200);
    },
  });

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
  }, [rate]);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, []);

  const stepFrame = useCallback((deltaFrames: number) => {
    const el = videoRef.current;
    if (!el) return;
    el.pause();
    const maxTime = Number.isFinite(el.duration) ? el.duration : 0;
    const next = Math.min(maxTime, Math.max(0, el.currentTime + deltaFrames * FRAME_STEP_SECONDS));
    el.currentTime = next;
    setCurrentTime(next);
  }, []);

  const handleCaptureFrame = useCallback(async () => {
    const el = videoRef.current;
    if (!el || isAudio || el.videoWidth <= 0 || el.videoHeight <= 0) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = el.videoWidth;
      canvas.height = el.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');

      const normPath = filePath.replace(/\//g, '\\');
      const slashIdx = normPath.lastIndexOf('\\');
      const parentDir = slashIdx > 0 ? normPath.slice(0, slashIdx) : '';
      const stem = name.replace(/\.[^.]+$/, '');
      const msStamp = Math.round(el.currentTime * 1000);
      const defaultName = `${stem}_frame_${msStamp}ms.png`;

      if (isTauriRuntime()) {
        const chosen = await pickSaveDocument(parentDir, defaultName);
        if (!chosen) return;
        const saved = await saveBinaryFile(chosen, dataUrl);
        setSnapshotNotice(`已保存截图：${saved.name}`);
      } else {
        setSnapshotNotice(`已截取 ${canvas.width}×${canvas.height} 帧图像`);
      }
      window.setTimeout(() => setSnapshotNotice(null), 2600);
    } catch (err) {
      setSnapshotNotice(`截帧失败：${String(err)}`);
      window.setTimeout(() => setSnapshotNotice(null), 3200);
    }
  }, [filePath, isAudio, name]);

  return (
    <div
      data-video-pane="true"
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--dp-surface)' }}
    >
      {/* Top Toolbar */}
      <div
        className="min-h-9 px-3 py-1 flex flex-wrap items-center justify-between text-xs border-b shrink-0 gap-2 select-none"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0 max-w-[40%]">
          <FileBadge kind="video" language={ext} name={name} />
          <span
            className="truncate font-semibold"
            style={{ color: 'var(--dp-text)' }}
            title={filePath}
          >
            {name}
          </span>
          {dimensions && (
            <span className="hidden lg:inline font-mono text-[10.5px] opacity-75 shrink-0">
              {dimensions.w}×{dimensions.h}
            </span>
          )}
          {typeof liveSizeBytes === 'number' && liveSizeBytes > 0 && (
            <span className="hidden xl:inline font-mono text-[10.5px] opacity-65 shrink-0">
              {formatFileSize(liveSizeBytes)}
            </span>
          )}
        </div>

        {/* Playback Controls */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {!isAudio && (
            <div
              className="flex items-center p-0.5 rounded-lg border"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
              }}
            >
              <button
                type="button"
                onClick={() => stepFrame(-1)}
                title="后退 1 帧 (约 33ms)"
                className="flex items-center gap-0.5 px-1.5 py-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 text-[11px]"
              >
                <SkipBack className="w-3 h-3" />
                <span className="hidden sm:inline">-1帧</span>
              </button>
              <button
                type="button"
                onClick={togglePlay}
                title={playing ? '暂停' : '播放'}
                className="px-2 py-0.5 rounded bg-blue-600 text-white hover:bg-blue-700 transition"
              >
                {playing ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              </button>
              <button
                type="button"
                onClick={() => stepFrame(1)}
                title="前进 1 帧 (约 33ms)"
                className="flex items-center gap-0.5 px-1.5 py-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 text-[11px]"
              >
                <span className="hidden sm:inline">+1帧</span>
                <SkipForward className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Speed selector */}
          <select
            aria-label="播放倍速"
            value={rate}
            onChange={(e) => setRate(Number(e.target.value))}
            className="px-1.5 py-0.5 rounded-lg border text-[11px] font-mono outline-none"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
              color: 'var(--dp-text)',
            }}
          >
            {PLAYBACK_RATES.map((r) => (
              <option key={r} value={r}>
                {r}x
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setLoop((v) => !v)}
            title="循环播放开关（适合观察 CFD 流场周期动画）"
            aria-pressed={loop}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] font-medium transition ${
              loop
                ? 'bg-blue-600/15 text-blue-600 dark:text-sky-300 border-blue-500/40'
                : 'hover:opacity-85'
            }`}
            style={
              loop
                ? undefined
                : {
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                  }
            }
          >
            <Repeat className="w-3 h-3" />
            <span className="hidden md:inline">循环</span>
          </button>

          {!isAudio && (
            <button
              type="button"
              onClick={() => void handleCaptureFrame()}
              title="将当前视频画面以原始分辨率保存为 PNG 图片"
              className="flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold transition"
            >
              <Camera className="w-3 h-3" />
              <span>截取当前帧</span>
            </button>
          )}
        </div>

        {/* Right External Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="hidden lg:inline font-mono text-[11px] opacity-75">
            {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
          </span>
          {isTauriRuntime() && (
            <>
              <button
                type="button"
                onClick={() => void revealInExplorer(filePath)}
                title="在资源管理器中定位"
                className="p-1 rounded border hover:opacity-85"
                style={{
                  backgroundColor: 'var(--dp-surface)',
                  borderColor: 'var(--dp-border-strong)',
                }}
              >
                <FolderSearch className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void openFileInSystem(filePath)}
                title="用系统默认播放器打开"
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white font-semibold"
              >
                <ExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">默认播放器</span>
              </button>
            </>
          )}
        </div>
      </div>

      {snapshotNotice && (
        <div className="px-3 py-1.5 text-xs bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-b border-emerald-500/25 flex items-center gap-1.5 shrink-0">
          <Check className="w-3.5 h-3.5" />
          <span>{snapshotNotice}</span>
        </div>
      )}

      {/* Viewport */}
      <div className="flex-1 min-h-0 flex items-center justify-center bg-slate-950/95 p-4 relative overflow-hidden">
        {mediaError ? (
          <div
            className="max-w-md w-full rounded-2xl border p-6 text-center space-y-3"
            style={{
              backgroundColor: 'var(--dp-sidebar)',
              borderColor: 'var(--dp-border)',
              color: 'var(--dp-text)',
            }}
          >
            <AlertTriangle className="w-8 h-8 text-amber-500 mx-auto" />
            <div className="text-sm font-bold">当前视频编码暂不支持内置解码</div>
            <p className="text-xs" style={{ color: 'var(--dp-text-secondary)' }}>
              {mediaError}（如 `.avi` / HEVC 等专有编码，可点击下方按钮直接用系统播放器打开）
            </p>
            <button
              type="button"
              onClick={() => void openFileInSystem(filePath)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>用系统默认播放器打开</span>
            </button>
          </div>
        ) : isAudio ? (
          <div
            className="max-w-lg w-full rounded-2xl border p-6 space-y-4 text-center"
            style={{
              backgroundColor: 'var(--dp-sidebar)',
              borderColor: 'var(--dp-border)',
              color: 'var(--dp-text)',
            }}
          >
            <div className="w-14 h-14 rounded-2xl bg-blue-500/15 text-blue-500 flex items-center justify-center mx-auto">
              <Music className="w-7 h-7" />
            </div>
            <div className="text-sm font-bold break-all">{name}</div>
            <audio
              ref={videoRef as unknown as React.RefObject<HTMLAudioElement>}
              src={streamUrl}
              controls
              loop={loop}
              className="w-full"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
              onLoadedMetadata={(e) => {
                setDuration(e.currentTarget.duration);
                e.currentTarget.playbackRate = rate;
              }}
              onError={() => setMediaError('无法加载该音频文件')}
            />
          </div>
        ) : (
          <video
            ref={videoRef}
            src={streamUrl}
            controls
            loop={loop}
            crossOrigin="anonymous"
            playsInline
            className="max-h-full max-w-full rounded-xl shadow-2xl bg-black outline-none"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              setDuration(v.duration);
              setDimensions({ w: v.videoWidth, h: v.videoHeight });
              v.playbackRate = rate;
            }}
            onError={() =>
              setMediaError(`WebView2 无法解码此 .${ext} 文件`)
            }
          />
        )}
      </div>
    </div>
  );
};

export default VideoPane;
