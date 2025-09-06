import React, { useCallback, useRef, useState, useEffect } from "react";
import JSZip from "jszip";
import { saveAs } from "file-saver";
import { FileArchive, ImagePlus, Layers, Loader2, RefreshCw, Trash2, Upload, Download } from "lucide-react";

// 一括処理の制限（用途に応じて調整してください）
const LIMITS = {
  MAX_FILES_PER_BATCH: 100,           // 一回の追加操作での最大枚数
  MAX_TOTAL_BYTES: 500 * 1024 * 1024, // 受け付け済み＋今回分の総容量上限（例: 500MB）
  MAX_PER_FILE_BYTES: 30 * 1024 * 1024, // 1枚あたり上限（例: 30MB）
  MAX_WIDTH: 8000,                    // 画像の最大横幅（px）
  MAX_HEIGHT: 8000,                   // 画像の最大縦幅（px）
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024, sizes = ["B","KB","MB","GB","TB"];
  const i = Math.floor(Math.log(bytes)/Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

// ===== util =====
function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }
function fitByMaxWidth(origW, origH, maxW) {
  if (!maxW || origW <= maxW) return { w: origW, h: origH, ratio: 1 };
  const ratio = maxW / origW;
  return { w: Math.round(origW * ratio), h: Math.round(origH * ratio), ratio };
}
function suggestOutName(name, format = "png") {
  const dot = name.lastIndexOf(".");
  const base = dot > -1 ? name.slice(0, dot) : name;
  return base + "_overlay." + (format === "jpeg" ? "jpg" : "png");
}


// ===== square crop utils =====
// 画像(baseW, baseH)に対して、zoom・中心(cx,cy)から正方形のソース矩形を返す
// zoom=1 で短辺ぴったり。zoom>1 でより狭い領域（ズーム）。
// cx, cy は 0〜1 の正規化座標（画像全体に対する中心位置）
function computeSquareCropRect(baseW, baseH, zoom, cx, cy) {
  const shortSide = Math.min(baseW, baseH);
  const side = Math.max(1, Math.round(shortSide / Math.max(1, zoom))); // ズームで切り出しサイズが小さくなる

  // 目標中心（px）
  let centerX = Math.round(baseW * cx);
  let centerY = Math.round(baseH * cy);

  // 左上を算出して、はみ出さないようにクランプ
  let x = centerX - Math.floor(side / 2);
  let y = centerY - Math.floor(side / 2);
  x = Math.max(0, Math.min(baseW - side, x));
  y = Math.max(0, Math.min(baseH - side, y));

  return { x, y, size: side };
}

// itemごとの上書きがあればそれを優先し、なければ共通設定を使う。
// 返り値はクロップの有効/無効・ズーム・中心位置・出力ピクセル（最大8000にクランプ）。
function resolveCropForItem(item, common, baseBmp) {
  const o = item.cropOverride || {};
  const enabled = item.cropOverride ? true : common.enabled;
  const zoom = (o.zoom ?? common.zoom) || 1;
  const cx = (o.cx ?? common.cx) ?? 0.5;
  const cy = (o.cy ?? common.cy) ?? 0.5;
  const outPx = (o.outPx ?? common.outPx) || 0;

  // 極端な値の防止（最小32px相当までズーム可能）
  const shortSide = Math.min(baseBmp.width, baseBmp.height);
  const maxZoom = Math.max(1, shortSide / 32);

  return {
    enabled,
    zoom: Math.max(1, Math.min(maxZoom, zoom)),
    cx: Math.max(0, Math.min(1, cx)),
    cy: Math.max(0, Math.min(1, cy)),
    outPx: Math.max(0, Math.min(8000, outPx)),
  };
}


// 画像デコード（ImageBitmap 非対応ならフォールバック）
async function decodeBitmapFromFile(fileOrBlob) {
  try {
    if (typeof createImageBitmap !== "undefined") {
      const bmp = await createImageBitmap(fileOrBlob);
      return { width: bmp.width, height: bmp.height, drawable: bmp, close: () => bmp.close() };
    }
  } catch (e) {
    console.warn("createImageBitmap失敗、フォールバックへ:", e);
  }

  const url = URL.createObjectURL(fileOrBlob);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.crossOrigin = "anonymous";
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    return { width: img.width, height: img.height, drawable: img, close: () => {} };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function OverlayBatchTool() {
  const [items, setItems] = useState([]);
  const [overlayFile, setOverlayFile] = useState(null);
  const [overlayURLText, setOverlayURLText] = useState("");
  const [exportLongEdge, setExportLongEdge] = useState(0);
  const [longEdgeInput, setLongEdgeInput] = useState("0");

  // ★ 初期値の変更：位置=中央、スケール=70%、不透明度=100%
  const [position, setPosition] = useState("center");
  const [scalePct, setScalePct] = useState(70);
  const [opacity, setOpacity] = useState(100);
  const [offsetX, setOffsetX] = useState(16);
  const [offsetY, setOffsetY] = useState(16);
  const [exportMaxW, setExportMaxW] = useState(0);
  const PREVIEW_MAX_W = 1024; // 好みで 768/1200 などに

  // ▼ トリミング（正方形）設定：共通デフォルト
  const [cropEnabled, setCropEnabled] = useState(false);
  const [cropZoom, setCropZoom] = useState(1);   // 1〜5程度を想定
  const [cropCx, setCropCx] = useState(0.5);     // 0〜1（中心X）
  const [cropCy, setCropCy] = useState(0.5);     // 0〜1（中心Y）
  const [cropOutputPx, setCropOutputPx] = useState(0); // 0=元の短辺そのまま
  const [cropOutputInput, setCropOutputInput] = useState("0"); // 表示用文字列
  const setCropOutput = (v) => {
    const n = Math.max(0, Math.min(8000, Math.round(Number(v) || 0)));
    setCropOutputPx(n);
    setCropOutputInput(String(n));
  };

  // 出力形式: 'png' | 'jpeg'
  const [exportFormat, setExportFormat] = useState("png");
  // （任意）JPEG品質。必要なければ固定値でOK
  const [jpegQuality, setJpegQuality] = useState(0.92);

  // ▼ オーバーレイPNGのプレビュー用
    const [overlayPreviewUrl, setOverlayPreviewUrl] = useState("");
    const [overlayWH, setOverlayWH] = useState({ w: 0, h: 0 });

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0 });

  // 一括プレビュー用のトリガー
  const [previewAllSeq, setPreviewAllSeq] = useState(0);

  const inputRef = useRef(null);
  const overlayFileRef = useRef(null);

  function computeRect(baseW, baseH, overlayW, overlayH, p) {
    const targetW = Math.max(1, Math.round((baseW * p.scalePct) / 100));
    const ratio = targetW / overlayW;
    const targetH = Math.max(1, Math.round(overlayH * ratio));
  
    let x = 0, y = 0;
    switch (p.position) {
      case "top-left":
        x = p.offsetX;
        y = p.offsetY;
        break;
      case "top-right":
        x = baseW - targetW - p.offsetX;
        y = p.offsetY;
        break;
      case "center":
        x = Math.round((baseW - targetW) / 2);
        y = Math.round((baseH - targetH) / 2);
        break;
      case "center-top":      // ★ 中央上
        x = Math.round((baseW - targetW) / 2);
        y = p.offsetY;
        break;
      case "center-bottom":   // ★ 中央下
        x = Math.round((baseW - targetW) / 2);
        y = baseH - targetH - p.offsetY;
        break;
      case "center-left":     // ★ 中央左
        x = p.offsetX;
        y = Math.round((baseH - targetH) / 2);
        break;
      case "center-right":    // ★ 中央右
        x = baseW - targetW - p.offsetX;
        y = Math.round((baseH - targetH) / 2);
        break;
      case "bottom-left":
        x = p.offsetX;
        y = baseH - targetH - p.offsetY;
        break;
      default: // bottom-right
        x = baseW - targetW - p.offsetX;
        y = baseH - targetH - p.offsetY;
        break;
    }
    return { x, y, w: targetW, h: targetH };
  }  

  // 追加ファイルを制限の範囲で受け付ける
  async function addFiles(files) {
    // 一度の操作での処理対象を上限までに切り詰め
    const incoming = Array.from(files).slice(0, LIMITS.MAX_FILES_PER_BATCH);

    // 既に受け付け済みの総容量
    const existingBytes = items.reduce((sum, it) => sum + (it.file?.size || 0), 0);

    const accepted = [];
    let acceptedBytes = 0;
    const rejects = []; // {name, reason}

    for (const f of incoming) {
      // ① 画像ファイルか
      if (!f.type?.startsWith?.("image/")) {
        rejects.push({ name: f.name, reason: "画像ファイルではありません" });
        continue;
      }

      // ② 1枚あたりの容量上限
      if (f.size > LIMITS.MAX_PER_FILE_BYTES) {
        rejects.push({
          name: f.name,
          reason: `1枚あたりの上限超過 (${formatBytes(f.size)} > ${formatBytes(LIMITS.MAX_PER_FILE_BYTES)})`
        });
        continue;
      }

      // ③ 総容量上限（既存＋今回 accepted 分＋このファイル）
      if (existingBytes + acceptedBytes + f.size > LIMITS.MAX_TOTAL_BYTES) {
        rejects.push({
          name: f.name,
          reason: `総容量上限 (${formatBytes(LIMITS.MAX_TOTAL_BYTES)}) を超えるため除外`
        });
        continue;
      }

      // ④ 画像の解像度上限（px）チェック
      let bmp;
      try {
        bmp = await decodeBitmapFromFile(f);
      } catch (e) {
        rejects.push({ name: f.name, reason: "画像の読み込みに失敗" });
        continue;
      }
      const w = bmp.width, h = bmp.height;
      if (w > LIMITS.MAX_WIDTH || h > LIMITS.MAX_HEIGHT) {
        if (bmp.close) bmp.close();
        rejects.push({
          name: f.name,
          reason: `解像度上限超過 (${w}×${h} > ${LIMITS.MAX_WIDTH}×${LIMITS.MAX_HEIGHT})`
        });
        continue;
      }

      // OK: 受け付け
      const url = URL.createObjectURL(f);
      accepted.push({ id: crypto.randomUUID(), name: f.name, file: f, url, w, h });
      acceptedBytes += f.size;
      if (bmp.close) bmp.close();
    }

    // 反映
    if (accepted.length) {
      setItems(prev => [...prev, ...accepted]);
    }

    // NGファイルの要約を通知（多すぎる時は先頭10件）
    if (rejects.length) {
      const lines = rejects.slice(0, 10).map(r => `- ${r.name}: ${r.reason}`).join("\n");
      const more = rejects.length > 10 ? `\n…他 ${rejects.length - 10} 件` : "";
      alert(`一部のファイルを受け付けられませんでした。\n${lines}${more}`);
    }

    // バッチ上限で切り詰めたときの注意
    if (files.length > incoming.length) {
      alert(`一度に追加できるのは最大 ${LIMITS.MAX_FILES_PER_BATCH} 枚です。残りは再度追加してください。`);
    }
  }


  const onDrop = useCallback(async (e) => {
    e.preventDefault();
    await addFiles(Array.from(e.dataTransfer.files || []));
  }, []);

  const onPickImages = useCallback(async (e) => {
    await addFiles(Array.from(e.target.files || []));
    e.currentTarget.value = "";
  }, []);

  const onPickOverlayFile = (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    if (!f.type.includes("png")) { alert("PNGを指定してください"); return; }
    setOverlayFile(f);
    setOverlayURLText(""); // ← URL欄をクリア（混乱防止）
  };

  const onOverlayURLApply = useCallback(async () => {
    if (!overlayURLText) return;
    const res = await fetch(overlayURLText, { cache: "no-store" });
    if (!res.ok) { alert("URLからPNGを取得できませんでした"); return; }
    const blob = await res.blob();
    setOverlayFile(new File([blob], "overlay.png", { type: "image/png" }));
  }, [overlayURLText]);

  // overlayFile が変わったらプレビューURLと寸法を更新
  useEffect(() => {
    if (!overlayFile) {
      setOverlayPreviewUrl("");
      setOverlayWH({ w: 0, h: 0 });
      return;
    }
    const url = URL.createObjectURL(overlayFile);
    setOverlayPreviewUrl(url);

    (async () => {
      try {
        const bmp = await decodeBitmapFromFile(overlayFile);
        setOverlayWH({ w: bmp.width, h: bmp.height });
        if (bmp.close) bmp.close();
      } catch { /* noop */ }
    })();

    return () => { URL.revokeObjectURL(url); };
  }, [overlayFile]);


  // プレビュー合成（UIは固定幅 PREVIEW_MAX_W を使用）
  async function composePreviewWithParams(item, overlayBmp, p) {
    const baseBmp = await decodeBitmapFromFile(item.file);

    // ▼ クロップ設定を解決（共通設定のみ使用：item.cropOverrideがあれば自動優先）
    const crop = resolveCropForItem(
      item,
      { enabled: cropEnabled, zoom: cropZoom, cx: cropCx, cy: cropCy, outPx: cropOutputPx },
      baseBmp
    );

    // プレビュー用の入力ソース矩形（クロップONなら正方形領域を使う）
    let srcX = 0, srcY = 0, srcW = baseBmp.width, srcH = baseBmp.height;
    if (crop.enabled) {
      const r = computeSquareCropRect(baseBmp.width, baseBmp.height, crop.zoom, crop.cx, crop.cy);
      srcX = r.x; srcY = r.y; srcW = r.size; srcH = r.size;
    }

    // 表示用は固定幅にフィット
    const fit = fitByMaxWidth(srcW, srcH, PREVIEW_MAX_W);
    const canvas = document.createElement("canvas");
    canvas.width = fit.w; canvas.height = fit.h;
    const ctx = canvas.getContext("2d", { alpha: true });

    ctx.save();
    ctx.setTransform(1,0,0,1,0,0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // ベース（必要なら src 指定でトリミング）
    ctx.drawImage(baseBmp.drawable, srcX, srcY, srcW, srcH, 0, 0, fit.w, fit.h);

    // オーバーレイ（元画像座標で算出→プレビュー座標へ射影）
    ctx.globalAlpha = clamp(p.opacity / 100, 0, 1);
    const rFull = computeRect(baseBmp.width, baseBmp.height, overlayBmp.width, overlayBmp.height, p);
    const scale = fit.w / srcW; // （正方形なら fit.w=fit.h）

    const r = {
      x: Math.round((rFull.x - srcX) * scale),
      y: Math.round((rFull.y - srcY) * scale),
      w: Math.round(rFull.w * scale),
      h: Math.round(rFull.h * scale),
    };

    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    ctx.drawImage(overlayBmp.drawable, r.x, r.y, r.w, r.h);

    ctx.restore();
    if (typeof baseBmp.close === "function") baseBmp.close();

    return canvas.toDataURL(
      exportFormat === "jpeg" ? "image/jpeg" : "image/png",
      exportFormat === "jpeg" ? jpegQuality : undefined
    );    
  }

  // 書き出し合成（トリミングONなら正方形出力。OFFなら長辺指定で従来通り）
  async function composeExportWithParams(item, overlayBmp, p) {
    const baseBmp = await decodeBitmapFromFile(item.file);

    // ▼ クロップ設定
    const crop = resolveCropForItem(
      item,
      { enabled: cropEnabled, zoom: cropZoom, cx: cropCx, cy: cropCy, outPx: cropOutputPx },
      baseBmp
    );

    // ソース矩形（クロップONなら正方形領域）
    let srcX = 0, srcY = 0, srcW = baseBmp.width, srcH = baseBmp.height;
    if (crop.enabled) {
      const r = computeSquareCropRect(baseBmp.width, baseBmp.height, crop.zoom, crop.cx, crop.cy);
      srcX = r.x; srcY = r.y; srcW = r.size; srcH = r.size;
    }

    // 出力サイズ決定
    let outW, outH, scale;
    if (crop.enabled) {
      // 指定あり→そのピクセル、指定なし→切り出し正方形のサイズ（=srcW）
      const target = (crop.outPx && crop.outPx > 0) ? crop.outPx : srcW;
      outW = target; outH = target;             // 正方形出力
      scale = target / srcW;                    // src領域→出力の拡大率
    } else {
      // 従来仕様：長辺ピクセル（0なら原寸）
      if (p.exportLongEdge && p.exportLongEdge > 0) {
        const longSide = Math.max(baseBmp.width, baseBmp.height);
        const r = p.exportLongEdge / longSide;
        outW = Math.max(1, Math.round(baseBmp.width * r));
        outH = Math.max(1, Math.round(baseBmp.height * r));
        scale = r;
      } else {
        outW = baseBmp.width;
        outH = baseBmp.height;
        scale = 1;
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = outW; canvas.height = outH;
    const ctx = canvas.getContext("2d", { alpha: true });

    ctx.save();
    ctx.setTransform(1,0,0,1,0,0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // ベース描画（クロップONならソース矩形を出力にフィット）
    if (crop.enabled) {
      ctx.drawImage(baseBmp.drawable, srcX, srcY, srcW, srcH, 0, 0, outW, outH);
    } else {
      ctx.drawImage(baseBmp.drawable, 0, 0, outW, outH);
    }

    // オーバーレイ（元画像座標→出力座標へ射影）
    ctx.globalAlpha = clamp(p.opacity / 100, 0, 1);
    const rFull = computeRect(baseBmp.width, baseBmp.height, overlayBmp.width, overlayBmp.height, p);

    let r;
    if (crop.enabled) {
      const s = outW / srcW; // 正方形出力なので outW/srcW
      r = {
        x: Math.round((rFull.x - srcX) * s),
        y: Math.round((rFull.y - srcY) * s),
        w: Math.round(rFull.w * s),
        h: Math.round(rFull.h * s),
      };
    } else {
      r = {
        x: Math.round(rFull.x * scale),
        y: Math.round(rFull.y * scale),
        w: Math.round(rFull.w * scale),
        h: Math.round(rFull.h * scale),
      };
    }

    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    ctx.drawImage(overlayBmp.drawable, r.x, r.y, r.w, r.h);

    ctx.restore();
    if (typeof baseBmp.close === "function") baseBmp.close();

    const mime = p.exportFormat === "jpeg" ? "image/jpeg" : "image/png";
    const q = p.exportFormat === "jpeg" ? (p.jpegQuality ?? 0.92) : undefined;

    const blob = await new Promise((res) =>
      canvas.toBlob((b) => res(b), mime, q)
    );

    return blob;
  }



  // プレビューカード
  function PreviewCard({ item, params, overlayFile, previewAllSeq }) {
    const [thumb, setThumb] = useState("");
    const [loading, setLoading] = useState(false);
  
    // パラメータ変更時は一旦クリア（古い見た目を残さない）
    useEffect(() => { setThumb(""); }, [params]);
  
    // 一括プレビューの合図が来たら生成（自動）
    useEffect(() => {
      if (!overlayFile) return;
      let cancelled = false;
      (async () => {
        setLoading(true);
        try {
          const overlayBmp = await decodeBitmapFromFile(overlayFile);
          try {
            const url = await composePreviewWithParams(item, overlayBmp, params);
            if (!cancelled) setThumb(url);
          } finally {
            if (overlayBmp && typeof overlayBmp.close === "function") overlayBmp.close();
          }
        } catch (e) {
          console.error("一括プレビュー失敗:", e);
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
      return () => { cancelled = true; };
    }, [previewAllSeq, overlayFile]); // 合図 or オーバーレイが変わったら再生成
  
    // 単体ダウンロードのみ維持
    const downloadOne = useCallback(async () => {
      if (!overlayFile) return;
      setLoading(true);
      try {
        const overlayBmp = await decodeBitmapFromFile(overlayFile);
        const blob = await composeExportWithParams(item, overlayBmp, {
          ...params,
          exportFormat,
          jpegQuality,
        });
        if (overlayBmp.close) overlayBmp.close();
        saveAs(blob, suggestOutName(item.name, exportFormat));
      } finally { setLoading(false); }
    }, [item, overlayFile, params, exportFormat, jpegQuality]);    
  
    return (
      <div className="bg-white rounded shadow overflow-hidden">
        <div className="p-2 border-b flex justify-between">
          <div>
            <p className="text-sm font-medium" title={item.name}>{item.name}</p>
            <p className="text-xs text-slate-500">{item.w}×{item.h}</p>
          </div>
          {/* 右側ボタンは削除（自動プレビューのため不要） */}
        </div>
        <div className="aspect-video flex items-center justify-center bg-slate-50">
          {thumb ? (
            <img src={thumb} alt="preview" className="max-h-64 object-contain" />
          ) : (
            <img src={item.url} alt="source" className="max-h-64 object-contain opacity-60" />
          )}
        </div>
        <div className="p-2 border-t flex justify-between items-center">
          {loading ? (
            <span className="text-xs text-slate-500">生成中...</span>
          ) : (
            <span className="text-xs text-slate-400">準備完了</span>
          )}
          <button onClick={downloadOne} disabled={!overlayFile || loading} className="px-2 py-1 border rounded disabled:opacity-50">
            <Download className="w-4 h-4 inline mr-1" />DL
          </button>
        </div>
      </div>
    );
  }
  

  // 一括プレビューボタン
  const onPreviewAll = useCallback(() => {
    if (!overlayFile || items.length === 0) {
      alert("先に入力画像とオーバーレイPNGを指定してください");
      return;
    }
    setPreviewAllSeq(s => s + 1);
  }, [overlayFile, items.length]);

  // ZIP一括
  const onZipAll = useCallback(async () => {
    if (!overlayFile) { alert("オーバーレイPNGを指定してください"); return; }
    if (!items.length) { alert("画像を追加してください"); return; }
  
    setBusy(true);
    setProgress({ current: 0, total: items.length });
  
    try {
      const overlayBmp = await decodeBitmapFromFile(overlayFile);
      try {
        const p = {
          position, scalePct, opacity, offsetX, offsetY,
          exportLongEdge, // ★ 長辺のみ
          exportFormat,
          jpegQuality,
        };
  
        const zip = new JSZip();
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const blob = await composeExportWithParams(it, overlayBmp, p);
          zip.file(suggestOutName(it.name, exportFormat), blob);
          setProgress({ current: i + 1, total: items.length });
          // UI更新のために譲る
          // eslint-disable-next-line no-await-in-loop
          await new Promise(r => setTimeout(r, 0));
        }
  
        const out = await zip.generateAsync({ type: "blob" });
        saveAs(out, `overlay_outputs_${new Date().toISOString().slice(0,10)}.zip`);
      } finally {
        if (typeof overlayBmp?.close === "function") overlayBmp.close();
      }
    } catch (e) {
      console.error("ZIP一括でエラー:", e);
      alert("ZIP一括でエラーが発生しました。ブラウザのコンソールを確認してください。");
    } finally {
      setBusy(false);
    }
  }, [items, overlayFile, position, scalePct, opacity, offsetX, offsetY, exportLongEdge, exportFormat, jpegQuality]);
  
  const clearAll = useCallback(() => {
    items.forEach(it => { try { URL.revokeObjectURL(it.url); } catch {} });
    setItems([]);
  }, [items]);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      <header className="sticky top-0 bg-white border-b p-2 flex items-center gap-3">
        <h1 className="font-bold flex items-center gap-2">
          <Layers className="w-5 h-5" /> 画像オーバーレイ一括処理
        </h1>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-slate-500 mr-2">
            {items.length} 枚 / 合計 {formatBytes(items.reduce((s, it) => s + (it.file?.size || 0), 0))}
          </span>
          <button
            onClick={onPreviewAll}
            disabled={busy || !items.length || !overlayFile}
            className="px-3 py-2 rounded-2xl bg-white border shadow-sm disabled:opacity-50"
          >
            <RefreshCw className="w-4 h-4 inline mr-1" />
            一括プレビュー
          </button>
          <button
            onClick={onZipAll}
            disabled={busy || !items.length || !overlayFile}
            className="px-3 py-2 rounded-2xl shadow-sm bg-slate-900 text-white disabled:opacity-50"
          >
            {busy ? (
              <>
                <Loader2 className="w-4 h-4 inline animate-spin mr-1" />
                書き出し中 {progress.current}/{progress.total}
              </>
            ) : (
              <>
                <FileArchive className="w-4 h-4 inline mr-1" />
                ZIPで一括書き出し
              </>
            )}
          </button>
        </div>
      </header>

      <main className="max-w-6xl mx-auto p-4 grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* 左パネル：入力・設定 */}
        <section className="space-y-4">
          <div className="bg-white rounded shadow p-3 space-y-2">
            <h2 className="font-semibold flex items-center gap-2"><ImagePlus className="w-5 h-5"/>画像追加</h2>
            <div onDrop={onDrop} onDragOver={(e)=>e.preventDefault()} className="border-2 border-dashed rounded p-4 text-center bg-slate-50">
              <p>ここに画像をドロップ</p>
              <button onClick={()=>inputRef.current?.click()} className="px-2 py-1 border rounded">ファイル選択</button>
              <input ref={inputRef} type="file" multiple accept="image/*" className="hidden" onChange={onPickImages}/>
            </div>
            <button onClick={clearAll} className="px-2 py-1 border rounded flex items-center gap-1">
              <Trash2 className="w-4 h-4"/>全削除
            </button>
            <p className="text-xs text-red-600">
              ⚠️一度に追加できる画像は最大 {LIMITS.MAX_FILES_PER_BATCH} 枚<br/>
              1枚あたり {formatBytes(LIMITS.MAX_PER_FILE_BYTES)} まで、
              合計 {formatBytes(LIMITS.MAX_TOTAL_BYTES)} まで、<br/>
              解像度は {LIMITS.MAX_WIDTH}×{LIMITS.MAX_HEIGHT} px 以内です。
            </p>
          </div>

          <div className="bg-white rounded shadow p-3 space-y-2">
            <h2 className="font-semibold flex items-center gap-2"><Upload className="w-5 h-5"/>オーバーレイPNG</h2>
            <button onClick={()=>overlayFileRef.current?.click()} className="px-2 py-1 border rounded">ファイル選択</button>
            <input ref={overlayFileRef} type="file" accept="image/png" className="hidden" onChange={onPickOverlayFile}/>
            <div className="flex gap-2">
              <input value={overlayURLText} onChange={(e)=>setOverlayURLText(e.target.value)} placeholder="PNGのURL" className="flex-1 border rounded px-2"/>
              <button onClick={onOverlayURLApply} className="px-2 py-1 border rounded"><RefreshCw className="w-4 h-4"/></button>
            </div>
          </div>

          {/* --- オーバーレイPNG プレビュー --- */}
          <div className="mt-2 rounded border bg-slate-50 p-2">
            <p className="text-sm font-medium">オーバーレイPNG プレビュー</p>

            {/* 選択中（適用済み）のプレビュー */}
            {overlayPreviewUrl ? (
              <div className="mt-2">
                <div className="w-full h-40 bg-white grid place-items-center overflow-hidden rounded">
                  <img
                    src={overlayPreviewUrl}
                    alt="overlay preview"
                    className="max-h-40 object-contain"
                    draggable={false}
                  />
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  {overlayWH.w} × {overlayWH.h} px（選択中）
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-500 mt-1">未選択</p>
            )}

            {/* URL欄に入力があるが、まだ「適用」していない場合のプレビュー */}
            {overlayURLText && !overlayFile && (
              <div className="mt-3">
                <p className="text-xs text-slate-500">URLプレビュー（未適用）</p>
                <div className="w-full h-40 bg-white grid place-items-center overflow-hidden rounded">
                  <img
                    src={overlayURLText}
                    alt="overlay url preview"
                    className="max-h-40 object-contain"
                    crossOrigin="anonymous"
                    draggable={false}
                    onError={(e) => { e.currentTarget.style.opacity = "0.3"; }}
                  />
                </div>
                <p className="text-[11px] text-slate-400 mt-1">
                  ※「適用」ボタンで現在のURLをオーバーレイに設定します
                </p>
              </div>
            )}

            <button
              type="button"
              onClick={() => { setOverlayFile(null); setOverlayURLText(""); }}
              className="mt-2 px-2 py-1 border rounded text-xs"
            >
              オーバーレイをクリア
            </button>
          </div>


          <div className="bg-white rounded shadow p-3 space-y-2">
            <h2 className="font-semibold">出力形式</h2>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="exportFormat"
                value="png"
                checked={exportFormat === "png"}
                onChange={(e)=>setExportFormat(e.target.value)}
              />
              <span>PNG（透過保持）</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="exportFormat"
                value="jpeg"
                checked={exportFormat === "jpeg"}
                onChange={(e)=>setExportFormat(e.target.value)}
              />
              <span>JPEG（軽量・非透過）</span>
            </label>

            {/* 任意：品質調整（隠してもOK） */}
            {exportFormat === "jpeg" && (
              <div className="mt-2">
                <label className="block text-sm mb-1">JPEG品質: {(jpegQuality*100)|0}%</label>
                <input
                  type="range" min={0.5} max={1} step={0.01}
                  value={jpegQuality}
                  onChange={(e)=>setJpegQuality(Number(e.target.value))}
                  className="w-full"
                />
                    <p className="text-xs text-slate-500 mt-1">
                      1.00 = 最高品質（ファイルサイズ大きめ）<br/>
                      0.92 = 推奨（画質とサイズのバランスが良い）<br/>
                      0.80 = 軽量化（やや圧縮感あり）
                    </p>
              </div>
            )}
          </div>

          <div className="bg-white rounded shadow p-3 space-y-3">
            <h2 className="font-semibold">画像出力サイズ</h2>

            {/* 出力の長辺（スライダー＋数値入力） */}
            <div>
              <label className="block text-sm mb-1">
                出力の長辺ピクセル（0=原寸のまま）: {exportLongEdge}px
              </label>

              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={0}
                  max={8000}        // ★ 最大値を 8000 に
                  step={32}
                  value={exportLongEdge}
                  onChange={(e) => {
                    const v = Math.max(0, Math.min(8000, Number(e.target.value) || 0));
                    setExportLongEdge(v);
                    setLongEdgeInput(String(v)); // 数値入力欄と同期
                  }}
                  className="w-full"
                />

                {/* 数値入力（先頭 0 を自動除去。空欄のときだけ 0 を見せる） */}
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={longEdgeInput}
                  onFocus={(e) => {
                    // 0 のときは空にして入力しやすく
                    if (e.target.value === "0") setLongEdgeInput("");
                  }}
                  onChange={(e) => {
                    // 数字以外は無視
                    const raw = e.target.value.replace(/[^\d]/g, "");
                    // 空欄は許容（フォーカス外れたら 0 に戻す）
                    if (raw === "") {
                      setLongEdgeInput("");
                      return;
                    }
                    // 先頭の 0 を除去して自然な入力に
                    const normalized = String(parseInt(raw, 10));
                    setLongEdgeInput(normalized);
                  }}
                  onBlur={() => {
                    // 空欄なら 0 に戻す、範囲にクランプ
                    const num = longEdgeInput === "" ? 0 : Math.min(8000, Math.max(0, parseInt(longEdgeInput, 10) || 0));
                    setExportLongEdge(num);
                    setLongEdgeInput(String(num));
                  }}
                  className="w-28 border rounded px-2 py-1"
                  placeholder="0"
                  aria-label="出力の長辺ピクセル"
                />
                <span className="text-xs text-slate-500">px</span>
              </div>

              <p className="text-xs text-slate-500 mt-1">
                指定すると縦横どちらか長い辺がこの値に合わせてリサイズされます（アスペクト比維持）。
              </p>
            </div>
          </div>

          <div className="bg-white rounded shadow p-3 space-y-3">
            <h2 className="font-semibold">トリミング（正方形）</h2>

            <label className="flex items-center gap-2">
              <input type="checkbox" checked={cropEnabled} onChange={(e)=>setCropEnabled(e.target.checked)} />
              <span>トリミングを有効にする（短辺基準の正方形）</span>
            </label>

            <div className={`${cropEnabled ? "" : "opacity-50 pointer-events-none"}`}>
              <div>
                <label className="block text-sm mb-1">ズーム: {cropZoom.toFixed(2)}x</label>
                <input type="range" min={1} max={5} step={0.01} value={cropZoom} onChange={(e)=>setCropZoom(Number(e.target.value))} className="w-full" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm mb-1">位置X: {Math.round(cropCx*100)}%</label>
                  <input type="range" min={0} max={1} step={0.001} value={cropCx} onChange={(e)=>setCropCx(Number(e.target.value))} className="w-full" />
                </div>
                <div>
                  <label className="block text-sm mb-1">位置Y: {Math.round(cropCy*100)}%</label>
                  <input type="range" min={0} max={1} step={0.001} value={cropCy} onChange={(e)=>setCropCy(Number(e.target.value))} className="w-full" />
                </div>
              </div>

              <div>
                <label className="block text-sm mb-1">
                  出力ピクセル（0=元の短辺）: {cropOutputPx}px
                </label>

                <div className="flex items-center gap-3">
                  {/* スライダー */}
                  <input
                    type="range"
                    min={0}
                    max={8000}
                    step={32}
                    value={cropOutputPx}
                    onChange={(e) => setCropOutput(e.target.value)}
                    className="w-full"
                  />

                  {/* 数値テキスト入力：先頭0除去／空欄OK（blurで0に戻す） */}
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={cropOutputInput}
                    onFocus={(e) => {
                      if (e.target.value === "0") setCropOutputInput(""); // 入力しやすくする
                    }}
                    onChange={(e) => {
                      // 数字以外を除去
                      const raw = e.target.value.replace(/[^\d]/g, "");
                      if (raw === "") {
                        setCropOutputInput(""); // 空欄は許容（見た目だけ空）
                        return;
                      }
                      // 先頭0を自動除去
                      const normalized = String(parseInt(raw, 10));
                      setCropOutputInput(normalized);
                    }}
                    onBlur={() => {
                      // 空欄なら 0 に戻す／範囲にクランプ → state 両方同期
                      setCropOutput(cropOutputInput === "" ? 0 : cropOutputInput);
                    }}
                    className="w-28 border rounded px-2 py-1"
                    placeholder="0"
                    aria-label="トリミング出力ピクセル"
                  />
                  <span className="text-xs text-slate-500">px</span>
                </div>

                <p className="text-xs text-slate-500 mt-1">
                  ※ トリミング有効時は「出力の長辺ピクセル」を無視し、この値の正方形で出力します。
                </p>
              </div>
            </div>
          </div>

          
          <div className="bg-white rounded shadow p-3 space-y-3">
            <h2 className="font-semibold">配置とスタイル</h2>
            <div>
              <label className="block text-sm mb-1">位置</label>
              <select
                className="w-full border rounded px-2 py-1 bg-white"
                value={position}
                onChange={(e)=>setPosition(e.target.value)}
              >
                <option value="top-left">左上</option>
                <option value="top-right">右上</option>
                <option value="center">中央</option>
                <option value="center-top">中央上</option>
                <option value="center-bottom">中央下</option>
                <option value="center-left">中央左</option>
                <option value="center-right">中央右</option>
                <option value="bottom-left">左下</option>
                <option value="bottom-right">右下</option>
              </select>
            </div>
            <div>
              <label className="block text-sm mb-1">スケール（ベース幅に対する%）: {scalePct}%</label>
              <input type="range" min={5} max={100} value={scalePct} onChange={(e)=>setScalePct(Number(e.target.value))} className="w-full" />
            </div>
            <div>
              <label className="block text-sm mb-1">不透明度: {opacity}%</label>
              <input type="range" min={0} max={100} value={opacity} onChange={(e)=>setOpacity(Number(e.target.value))} className="w-full" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm mb-1">オフセットX: {offsetX}px</label>
                <input type="range" min={0} max={200} value={offsetX} onChange={(e)=>setOffsetX(Number(e.target.value))} className="w-full" />
              </div>
              <div>
                <label className="block text-sm mb-1">オフセットY: {offsetY}px</label>
                <input type="range" min={0} max={200} value={offsetY} onChange={(e)=>setOffsetY(Number(e.target.value))} className="w-full" />
              </div>
            </div>
          </div>
        </section>

        {/* 右：プレビュー一覧 */}
        <section className="lg:col-span-2 space-y-3">
          <h2 className="font-semibold">プレビュー ({items.length})</h2>
          {items.length === 0 ? (
            <div className="p-6 text-center border rounded bg-white">画像を追加してください</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {items.map(it => (
                <PreviewCard
                  key={it.id}
                  item={it}
                  overlayFile={overlayFile}
                  params={{ position, scalePct, opacity, offsetX, offsetY, exportLongEdge }}
                  previewAllSeq={previewAllSeq}
                />
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
