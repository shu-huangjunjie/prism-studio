import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  ExternalLink,
  FolderSearch,
  Grid3x3,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import { isTauriRuntime, openFileInSystem, revealInExplorer } from '@/api/client';
import { FileBadge } from '@/components/FileBadge';
import { useExternalFileWatch } from '@/hooks/useExternalFileWatch';
import {
  appendAssetVersion,
  buildAssetStreamUrl,
  formatFileSize,
} from '@/utils/pathUtils';

export interface ParsedMesh {
  positions: Float32Array; // centered & normalized to radius ~1
  normals: Float32Array;
  triangleCount: number;
  vertexCount: number;
  rawSize: [number, number, number];
}

function finalizeMesh(
  rawPositions: Float32Array,
  rawNormals: Float32Array
): ParsedMesh {
  const vertexCount = rawPositions.length / 3;
  const triangleCount = Math.floor(vertexCount / 3);
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (let i = 0; i < rawPositions.length; i += 3) {
    const x = rawPositions[i];
    const y = rawPositions[i + 1];
    const z = rawPositions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const dx = Number.isFinite(maxX - minX) ? maxX - minX : 0;
  const dy = Number.isFinite(maxY - minY) ? maxY - minY : 0;
  const dz = Number.isFinite(maxZ - minZ) ? maxZ - minZ : 0;
  const cx = (minX + maxX) * 0.5 || 0;
  const cy = (minY + maxY) * 0.5 || 0;
  const cz = (minZ + maxZ) * 0.5 || 0;
  const maxSpan = Math.max(dx, dy, dz, 1e-6);
  const invScale = 1.7 / maxSpan;

  const positions = new Float32Array(rawPositions.length);
  for (let i = 0; i < rawPositions.length; i += 3) {
    positions[i] = (rawPositions[i] - cx) * invScale;
    positions[i + 1] = (rawPositions[i + 1] - cy) * invScale;
    positions[i + 2] = (rawPositions[i + 2] - cz) * invScale;
  }

  return {
    positions,
    normals: rawNormals,
    triangleCount,
    vertexCount,
    rawSize: [dx, dy, dz],
  };
}

function computeTriNormal(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number
): [number, number, number] {
  const ux = bx - ax,
    uy = by - ay,
    uz = bz - az;
  const vx = cx - ax,
    vy = cy - ay,
    vz = cz - az;
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  return [nx, ny, nz];
}

export function parseStlBuffer(buffer: ArrayBuffer): ParsedMesh {
  const view = new DataView(buffer);
  const isBinary =
    buffer.byteLength >= 84 &&
    84 + view.getUint32(80, true) * 50 === buffer.byteLength;

  if (isBinary) {
    const triCount = view.getUint32(80, true);
    const positions = new Float32Array(triCount * 9);
    const normals = new Float32Array(triCount * 9);
    let offset = 84;
    for (let t = 0; t < triCount; t++) {
      let nx = view.getFloat32(offset, true);
      let ny = view.getFloat32(offset + 4, true);
      let nz = view.getFloat32(offset + 8, true);
      const ax = view.getFloat32(offset + 12, true);
      const ay = view.getFloat32(offset + 16, true);
      const az = view.getFloat32(offset + 20, true);
      const bx = view.getFloat32(offset + 24, true);
      const by = view.getFloat32(offset + 28, true);
      const bz = view.getFloat32(offset + 32, true);
      const cx = view.getFloat32(offset + 36, true);
      const cy = view.getFloat32(offset + 40, true);
      const cz = view.getFloat32(offset + 44, true);
      if (Math.hypot(nx, ny, nz) < 1e-6) {
        [nx, ny, nz] = computeTriNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
      }
      const base = t * 9;
      positions[base] = ax;
      positions[base + 1] = ay;
      positions[base + 2] = az;
      positions[base + 3] = bx;
      positions[base + 4] = by;
      positions[base + 5] = bz;
      positions[base + 6] = cx;
      positions[base + 7] = cy;
      positions[base + 8] = cz;
      for (let k = 0; k < 3; k++) {
        normals[base + k * 3] = nx;
        normals[base + k * 3 + 1] = ny;
        normals[base + k * 3 + 2] = nz;
      }
      offset += 50;
    }
    return finalizeMesh(positions, normals);
  }

  // ASCII STL parser
  const text = new TextDecoder().decode(buffer);
  const posList: number[] = [];
  const normList: number[] = [];
  const vertRe = /vertex\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/g;
  const verts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = vertRe.exec(text)) !== null) {
    verts.push(Number(m[1]), Number(m[2]), Number(m[3]));
    if (verts.length === 9) {
      const [nx, ny, nz] = computeTriNormal(
        verts[0],
        verts[1],
        verts[2],
        verts[3],
        verts[4],
        verts[5],
        verts[6],
        verts[7],
        verts[8]
      );
      posList.push(...verts);
      normList.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      verts.length = 0;
    }
  }
  return finalizeMesh(new Float32Array(posList), new Float32Array(normList));
}

export function parseObjText(text: string): ParsedMesh {
  const vList: Array<[number, number, number]> = [];
  const posList: number[] = [];
  const normList: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v' && parts.length >= 4) {
      vList.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (parts[0] === 'f' && parts.length >= 4) {
      const indices: number[] = [];
      for (let i = 1; i < parts.length; i++) {
        const rawIdx = parseInt(parts[i].split('/')[0], 10);
        if (!Number.isNaN(rawIdx)) {
          const idx = rawIdx < 0 ? vList.length + rawIdx : rawIdx - 1;
          if (idx >= 0 && idx < vList.length) indices.push(idx);
        }
      }
      // Fan triangulate polygon faces
      for (let i = 1; i + 1 < indices.length; i++) {
        const a = vList[indices[0]];
        const b = vList[indices[i]];
        const c = vList[indices[i + 1]];
        const [nx, ny, nz] = computeTriNormal(
          a[0],
          a[1],
          a[2],
          b[0],
          b[1],
          b[2],
          c[0],
          c[1],
          c[2]
        );
        posList.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
        normList.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      }
    }
  }
  return finalizeMesh(new Float32Array(posList), new Float32Array(normList));
}

// Minimal 4x4 matrix math for orbit camera
function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

function buildModelView(yaw: number, pitch: number, dist: number, panX: number, panY: number): Float32Array {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  const rotY = new Float32Array([
    cy, 0, -sy, 0,
    0, 1, 0, 0,
    sy, 0, cy, 0,
    0, 0, 0, 1,
  ]);
  const rotX = new Float32Array([
    1, 0, 0, 0,
    0, cx, sx, 0,
    0, -sx, cx, 0,
    0, 0, 0, 1,
  ]);
  const trans = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    panX, panY, -dist, 1,
  ]);
  return mat4Multiply(trans, mat4Multiply(rotX, rotY));
}

export interface Model3DPaneProps {
  filePath: string;
  slashPath: string;
  name: string;
  language?: string;
  sizeBytes?: number;
  assetBaseUrl: string;
  isActive?: boolean;
  externalCheckTick?: number;
}

export const Model3DPane: React.FC<Model3DPaneProps> = ({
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
    return idx > 0 ? name.slice(idx + 1).toLowerCase() : (language || 'stl').toLowerCase();
  }, [language, name]);
  const [reloadKey, setReloadKey] = useState(0);
  const streamUrl = useMemo(
    () => appendAssetVersion(buildAssetStreamUrl(assetBaseUrl, slashPath), reloadKey),
    [assetBaseUrl, reloadKey, slashPath]
  );

  useEffect(() => {
    setReloadKey(0);
  }, [filePath]);

  useExternalFileWatch({
    filePath,
    enabled: true,
    isActive,
    externalCheckTick,
    debounceMs: 240,
    allowEmpty: false,
    onExternalChange: ({ modifiedMs }) => {
      setReloadKey((prev) => Math.max(prev + 1, modifiedMs || Date.now()));
    },
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [mesh, setMesh] = useState<ParsedMesh | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wireframe, setWireframe] = useState(false);

  const camRef = useRef({ yaw: 0.65, pitch: 0.42, dist: 3.1, panX: 0, panY: 0 });
  const dragRef = useRef<{ active: boolean; pan: boolean; x: number; y: number }>({
    active: false,
    pan: false,
    x: 0,
    y: 0,
  });
  const renderFnRef = useRef<() => void>(() => {});

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMesh(null);

    if (!streamUrl) {
      setLoading(false);
      setError('当前为演示环境，桌面端打开本地 .stl / .obj 即可 3D 交互旋转预览。');
      return;
    }

    fetch(streamUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return ext === 'obj' ? res.text().then(parseObjText) : res.arrayBuffer().then(parseStlBuffer);
      })
      .then((parsed) => {
        if (cancelled) return;
        if (parsed.triangleCount === 0) {
          throw new Error('未在模型文件中解析到有效三角面片');
        }
        setMesh(parsed);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ext, streamUrl]);

  // Setup WebGL renderer whenever mesh or wireframe mode changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !mesh) return;

    const gl = canvas.getContext('webgl', { antialias: true });
    if (!gl) {
      // Lightweight 2D fallback notice when WebGL context unavailable (e.g. headless jsdom)
      return;
    }

    const vsSrc = `
      attribute vec3 aPos;
      attribute vec3 aNorm;
      uniform mat4 uProj;
      uniform mat4 uMV;
      varying vec3 vNorm;
      varying vec3 vPos;
      void main() {
        vec4 mvPos = uMV * vec4(aPos, 1.0);
        vPos = mvPos.xyz;
        vNorm = normalize(mat3(uMV) * aNorm);
        gl_Position = uProj * mvPos;
      }
    `;
    const fsSrc = `
      precision mediump float;
      varying vec3 vNorm;
      varying vec3 vPos;
      uniform vec3 uColor;
      void main() {
        vec3 n = normalize(vNorm);
        if (!gl_FrontFacing) n = -n;
        vec3 l1 = normalize(vec3(0.6, 0.8, 1.0));
        vec3 l2 = normalize(vec3(-0.7, -0.3, 0.5));
        float d1 = max(dot(n, l1), 0.0);
        float d2 = max(dot(n, l2), 0.0) * 0.35;
        vec3 viewDir = normalize(-vPos);
        vec3 halfDir = normalize(l1 + viewDir);
        float spec = pow(max(dot(n, halfDir), 0.0), 36.0) * 0.25;
        vec3 col = uColor * (0.24 + d1 * 0.72 + d2) + vec3(spec);
        gl_FragColor = vec4(col, 1.0);
      }
    `;

    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    gl.useProgram(prog);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);

    const normBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
    const aNorm = gl.getAttribLocation(prog, 'aNorm');
    gl.enableVertexAttribArray(aNorm);
    gl.vertexAttribPointer(aNorm, 3, gl.FLOAT, false, 0, 0);

    const uProj = gl.getUniformLocation(prog, 'uProj');
    const uMV = gl.getUniformLocation(prog, 'uMV');
    const uColor = gl.getUniformLocation(prog, 'uColor');

    gl.enable(gl.DEPTH_TEST);

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.clearColor(0.07, 0.1, 0.16, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      const { yaw, pitch, dist, panX, panY } = camRef.current;
      const proj = mat4Perspective(Math.PI / 4, w / h, 0.05, 100);
      const mv = buildModelView(yaw, pitch, dist, panX, panY);
      gl.uniformMatrix4fv(uProj, false, proj);
      gl.uniformMatrix4fv(uMV, false, mv);

      if (wireframe) {
        gl.uniform3f(uColor, 0.35, 0.78, 0.98);
        gl.drawArrays(gl.LINES, 0, mesh.vertexCount);
      } else {
        gl.uniform3f(uColor, 0.32, 0.62, 0.92);
        gl.drawArrays(gl.TRIANGLES, 0, mesh.vertexCount);
      }
    };

    renderFnRef.current = draw;
    draw();

    const ro = new ResizeObserver(() => draw());
    ro.observe(canvas);
    return () => {
      ro.disconnect();
      gl.deleteBuffer(posBuf);
      gl.deleteBuffer(normBuf);
      gl.deleteProgram(prog);
    };
  }, [mesh, wireframe]);

  const setPresetView = useCallback((yaw: number, pitch: number) => {
    camRef.current = { yaw, pitch, dist: 3.1, panX: 0, panY: 0 };
    renderFnRef.current();
  }, []);

  return (
    <div
      data-model3d-pane="true"
      className="h-full w-full flex flex-col overflow-hidden select-none"
      style={{ backgroundColor: 'var(--dp-surface)' }}
    >
      {/* Header Bar */}
      <div
        className="min-h-9 px-3 py-1 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0"
        style={{
          backgroundColor: 'var(--dp-sidebar)',
          borderColor: 'var(--dp-border)',
          color: 'var(--dp-text-secondary)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <FileBadge kind="model3d" language={ext} name={name} />
          <span className="font-semibold truncate" style={{ color: 'var(--dp-text)' }}>
            {name}
          </span>
          {mesh && (
            <span className="hidden lg:inline font-mono text-[10.5px] opacity-75">
              {mesh.triangleCount.toLocaleString()} 面片 ·{' '}
              {mesh.rawSize.map((v) => v.toPrecision(3)).join(' × ')}
            </span>
          )}
          {typeof sizeBytes === 'number' && sizeBytes > 0 && (
            <span className="hidden xl:inline font-mono text-[10.5px] opacity-60">
              ({formatFileSize(sizeBytes)})
            </span>
          )}
        </div>

        {/* Camera Presets + Wireframe */}
        <div className="flex items-center gap-1 flex-wrap">
          {(
            [
              ['等轴测', 0.65, 0.42],
              ['正视', 0, 0],
              ['俯视', 0, 1.55],
              ['右视', -Math.PI / 2, 0],
            ] as const
          ).map(([label, y, p]) => (
            <button
              key={label}
              type="button"
              onClick={() => setPresetView(y, p)}
              className="px-2 py-0.5 rounded-lg border text-[11px] hover:opacity-85"
              style={{
                backgroundColor: 'var(--dp-surface)',
                borderColor: 'var(--dp-border-strong)',
              }}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setWireframe((v) => !v)}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] font-medium ${
              wireframe ? 'bg-violet-600 text-white border-violet-600' : 'hover:opacity-85'
            }`}
            style={
              wireframe
                ? undefined
                : {
                    backgroundColor: 'var(--dp-surface)',
                    borderColor: 'var(--dp-border-strong)',
                  }
            }
          >
            <Grid3x3 className="w-3 h-3" />
            <span>{wireframe ? '线框' : '实体'}</span>
          </button>
          <button
            type="button"
            onClick={() => setPresetView(0.65, 0.42)}
            title="重置视角"
            className="p-1 rounded-lg border hover:opacity-85"
            style={{
              backgroundColor: 'var(--dp-surface)',
              borderColor: 'var(--dp-border-strong)',
            }}
          >
            <RotateCcw className="w-3 h-3" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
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
                title="用 SolidWorks / NX / ParaView / 3D 查看器打开"
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-700 text-white font-semibold"
              >
                <ExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">默认 CAD 打开</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* 3D Canvas Viewport */}
      <div className="flex-1 min-h-0 relative bg-[#121a29]">
        {loading ? (
          <div className="h-full w-full flex items-center justify-center gap-2 text-xs text-slate-300">
            <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
            <span>正在解析 3D 几何网格...</span>
          </div>
        ) : error ? (
          <div className="h-full w-full flex items-center justify-center p-6">
            <div className="max-w-md rounded-2xl border border-slate-700 bg-slate-900/90 p-5 text-center space-y-3 text-slate-200">
              <Box className="w-8 h-8 text-violet-400 mx-auto" />
              <div className="text-sm font-bold">3D 模型预览提示</div>
              <p className="text-xs text-slate-400">{error}</p>
            </div>
          </div>
        ) : (
          <>
            <canvas
              ref={canvasRef}
              className="w-full h-full block cursor-grab active:cursor-grabbing"
              onContextMenu={(e) => e.preventDefault()}
              onMouseDown={(e) => {
                dragRef.current = {
                  active: true,
                  pan: e.button === 2 || e.shiftKey,
                  x: e.clientX,
                  y: e.clientY,
                };
              }}
              onMouseMove={(e) => {
                if (!dragRef.current.active) return;
                const dx = e.clientX - dragRef.current.x;
                const dy = e.clientY - dragRef.current.y;
                dragRef.current.x = e.clientX;
                dragRef.current.y = e.clientY;
                if (dragRef.current.pan) {
                  camRef.current.panX += dx * 0.004 * camRef.current.dist;
                  camRef.current.panY -= dy * 0.004 * camRef.current.dist;
                } else {
                  camRef.current.yaw += dx * 0.008;
                  camRef.current.pitch = Math.max(
                    -1.55,
                    Math.min(1.55, camRef.current.pitch + dy * 0.008)
                  );
                }
                renderFnRef.current();
              }}
              onMouseUp={() => {
                dragRef.current.active = false;
              }}
              onMouseLeave={() => {
                dragRef.current.active = false;
              }}
              onWheel={(e) => {
                e.preventDefault();
                const factor = e.deltaY > 0 ? 1.1 : 0.91;
                camRef.current.dist = Math.max(
                  0.6,
                  Math.min(18, camRef.current.dist * factor)
                );
                renderFnRef.current();
              }}
            />
            <div className="absolute bottom-3 left-3 px-2.5 py-1 rounded-lg bg-black/55 text-[11px] text-slate-300 backdrop-blur-xs pointer-events-none">
              左键拖拽旋转 · 滚轮缩放 · Shift/右键拖拽平移
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default Model3DPane;
