import { draftCanvas, draftLayerDocumentBounds, draftLayerTransform, layerSurface, paintDraft, paintDraftLayerPixels, type DraftLayerMatrix, type DraftWorkingDocument } from "./draftDocument";
import { decodeLayerImage, paintLayerText, renderLayerDocumentCanvas, renderTextLayer, styledLayerTextSpans, type LayerDocument, type LayerText } from "./layerDocument";

function psdTextStyle(style: Pick<LayerText, "fontFamily" | "color" | "bold" | "italic" | "underline" | "strikethrough">, fontNames: Record<string, string>): import("ag-psd").TextStyle {
  return {
    font: { name: fontNames[style.fontFamily] ?? style.fontFamily }, fauxBold: style.bold, fauxItalic: !!style.italic,
    underline: !!style.underline, strikethrough: !!style.strikethrough,
    fillColor: { r: parseInt(style.color.slice(1, 3), 16), g: parseInt(style.color.slice(3, 5), 16), b: parseInt(style.color.slice(5, 7), 16) },
  };
}

function psdText(text: LayerText | undefined) {
  const spans = text ? styledLayerTextSpans(text) : [];
  const nonblank = spans.filter(({ content }) => content.trim());
  const shadow = nonblank.length > 0 && nonblank.every(({ style }) => style.shadow);
  const pixelText = shadow && text ? { ...text, shadow: false, runs: text.runs?.map(run => ({ ...run, shadow: false })) } : text;
  return { spans, shadow, pixelText };
}

function psdTextMetadata(text: LayerText | undefined, layout: ReturnType<typeof psdText>, transform: DraftLayerMatrix,
  fontNames: Record<string, string>): Pick<import("ag-psd").Layer, "text" | "effects"> {
  if (!text) return {};
  const visibleFontSize = text.fontSize * Math.hypot(transform[2], transform[3]);
  return {
    ...(layout.shadow ? { effects: { dropShadow: [{ enabled: true, present: true, useGlobalLight: false,
      angle: 90, distance: { units: "Pixels", value: visibleFontSize * .08 }, size: { units: "Pixels", value: visibleFontSize * .1 },
      color: { r: 0, g: 0, b: 0 }, opacity: .4, blendMode: "multiply" }] } } : {}),
    text: {
      text: text.content.replace(/\n/g, "\r"),
      transform,
      shapeType: "box", boxBounds: [0, 0, text.boxWidth, text.boxHeight],
      antiAlias: "smooth",
      style: { ...psdTextStyle(text, fontNames), fontSize: text.fontSize,
        autoLeading: false, leading: text.fontSize * text.lineHeight, tracking: text.letterSpacing / text.fontSize * 1000 },
      ...(text.runs?.length ? { styleRuns: layout.spans.map(({ content, style }) => ({ length: content.length, style: psdTextStyle(style, fontNames) })) } : {}),
      paragraphStyle: { justification: text.align },
    },
  };
}

function checkPsdBudget(extents: readonly { width: number; height: number }[], width: number, height: number) {
  const pixels = width * height + extents.reduce((sum, extent) => sum + extent.width * extent.height, 0);
  // ag-psd retains each layer buffer during serialization.
  if (pixels > 64_000_000 || extents.some(extent => extent.width > 30000 || extent.height > 30000)) {
    throw new Error("图层尺寸过大，无法安全导出 PSD，请缩小图层后重试");
  }
}

async function encodePsd(canvas: HTMLCanvasElement, children: import("ag-psd").Layer[]): Promise<Uint8Array> {
  const { writePsdUint8Array } = await import("ag-psd");
  return writePsdUint8Array({ width: canvas.width, height: canvas.height, children, canvas }, { generateThumbnail: true, noBackground: true });
}

/** PSD keeps a pixel preview for each layer as well as editable type metadata. */
export async function exportLayerPsd(document: LayerDocument, fontNames: Record<string, string> = {}): Promise<Uint8Array> {
  const extents = document.layers.map(layer => ({
    width: Math.ceil(layer.x + layer.width) - Math.floor(layer.x),
    height: Math.ceil(layer.y + layer.height) - Math.floor(layer.y),
  }));
  checkPsdBudget(extents, document.width, document.height);
  const children: import("ag-psd").Layer[] = [];
  // ag-psd serializes children bottom-to-top (Photoshop's DOM reads them reversed).
  for (const [index, layer] of document.layers.entries()) {
    const left = Math.floor(layer.x), top = Math.floor(layer.y);
    const canvas = window.document.createElement("canvas");
    canvas.width = extents[index].width; canvas.height = extents[index].height;
    const text = layer.text, layout = psdText(text);
    const image = await decodeLayerImage(layout.pixelText ? await renderTextLayer(layout.pixelText) : layer.dataUrl);
    canvas.getContext("2d")!.drawImage(image, layer.x - left, layer.y - top, layer.width, layer.height);
    children.push({ name: layer.name, left, top, canvas, hidden: !layer.visible, opacity: layer.opacity, blendMode: "normal",
      ...psdTextMetadata(text, layout, text ? [layer.width / text.boxWidth, 0, 0, layer.height / text.boxHeight, layer.x, layer.y]
        : [1, 0, 0, 1, layer.x, layer.y], fontNames),
    });
  }
  return encodePsd(await renderLayerDocumentCanvas(document), children);
}

export async function exportDraftPsd(doc: DraftWorkingDocument, fontNames: Record<string, string> = {}): Promise<Uint8Array> {
  const extents = doc.layers.map(layer => {
    const bounds = draftLayerDocumentBounds(layer);
    const left = Math.floor(bounds.x), top = Math.floor(bounds.y);
    return { left, top, width: Math.ceil(bounds.x + bounds.width) - left,
      height: Math.ceil(bounds.y + bounds.height) - top };
  });
  checkPsdBudget(extents, doc.width, doc.height);
  const children = doc.layers.map((layer, index): import("ag-psd").Layer => {
    const { left, top, width, height } = extents[index];
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d")!;
    const backing = layerSurface(layer);
    const [a, b, c, d, e, f] = draftLayerTransform(layer);
    const text = layer.text, layout = psdText(text);
    if (layout.shadow && layout.pixelText) {
      const source = draftCanvas(backing.width, backing.height);
      paintLayerText(source.getContext("2d")!, layout.pixelText);
      context.setTransform(a, b, c, d, e - left, f - top);
      context.drawImage(source, 0, 0);
    } else {
      // Bake enabled mask alpha before resampling so the exported pixels match the editor.
      context.translate(-left, -top);
      paintDraftLayerPixels(context, layer);
    }
    const blendMode = layer.blendMode === "soft-light" ? "soft light" : layer.blendMode === "hard-light" ? "hard light" : layer.blendMode ?? "normal";
    return { name: layer.name, left, top, canvas, hidden: !layer.visible, opacity: layer.opacity, blendMode,
      ...psdTextMetadata(text, layout, [a, b, c, d, e, f], fontNames) };
  });
  const composite = draftCanvas(doc.width, doc.height);
  paintDraft(composite, doc);
  return encodePsd(composite, children);
}

export function exportBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return btoa(binary);
}
