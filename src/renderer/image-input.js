// 把粘贴进来的图片整理成适合识别文字的大小：太大的缩小，很小的放大一点，长截图切成几段（整张缩小的话字会看不清）。

const MAX_EDGE = 2576; // 模型能看清的最大边长，再大也会被接口缩小
const LONG_RATIO = 2.2; // 高度超过宽度的这么多倍时按长截图处理
const SLICE_WIDTH = 1200;
const SLICE_HEIGHT = 1500;
const SLICE_OVERLAP = 80; // 相邻两段重叠一点，避免正好把一行字切成两半
const MAX_SLICES = 12;
const PNG_MAX_BYTES = 1_500_000; // 截图用 PNG 最清晰，太大时改用 JPEG
const THUMB_EDGE = 160;

/** 计算缩放后的尺寸和每一段的上下位置。 */
export function planSlices(width, height) {
  if (height / width <= LONG_RATIO) {
    const small = width * height < 200_000 ? 2 : 1;
    const scale = Math.min(small, MAX_EDGE / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    return { width: w, height: h, slices: [{ top: 0, height: h }] };
  }
  const step = SLICE_HEIGHT - SLICE_OVERLAP;
  const maxHeight = MAX_SLICES * step + SLICE_OVERLAP;
  const scale = Math.min(1, SLICE_WIDTH / width, maxHeight / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.min(maxHeight, Math.round(height * scale)));
  const slices = [];
  for (let top = 0; ; top += step) {
    slices.push({ top, height: Math.min(SLICE_HEIGHT, h - top) });
    if (top + SLICE_HEIGHT >= h) break;
  }
  return { width: w, height: h, slices };
}

function draw(bitmap, width, height, top, sliceHeight) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = sliceHeight;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // 透明背景转成 JPEG 会变黑，先铺白底
  ctx.fillRect(0, 0, width, sliceHeight);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, -top, width, height);
  return canvas;
}

async function encode(canvas) {
  const toBlob = (type, quality) =>
    new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("图片转换失败"))), type, quality));
  let blob = await toBlob("image/png");
  if (blob.size > PNG_MAX_BYTES) blob = await toBlob("image/jpeg", 0.9);
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { mediaType: blob.type, data: url.slice(url.indexOf(",") + 1) };
}

/** @returns {Promise<{ thumb: string, parts: Array<{ mediaType: string, data: string }> }>} */
export async function prepareImage(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const plan = planSlices(bitmap.width, bitmap.height);
    const parts = [];
    for (const s of plan.slices) parts.push(await encode(draw(bitmap, plan.width, plan.height, s.top, s.height)));

    // 缩略图：长截图只取顶部一块
    const side = Math.min(bitmap.height, bitmap.width * 1.5);
    const k = Math.min(1, THUMB_EDGE / Math.max(bitmap.width, side));
    const tw = Math.max(1, Math.round(bitmap.width * k));
    const thumb = draw(bitmap, tw, Math.round(bitmap.height * k) || 1, 0, Math.max(1, Math.round(side * k)));
    return { thumb: thumb.toDataURL("image/png"), parts };
  } finally {
    bitmap.close();
  }
}

/** 粘贴的内容里如果是图片就返回它。Word、Excel 复制的内容同时带有文字和图片，这时按文字处理。 */
export function pastedImage(data) {
  const file = [...(data?.files ?? [])].find((f) => f.type.startsWith("image/"));
  if (!file) return null;
  const text = data.getData("text/plain").trim();
  return !text || text === file.name ? file : null;
}
