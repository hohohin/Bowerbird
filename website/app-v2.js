import { createAccountGenerationUI, loadAccountSDK } from "./account-generation.js";
import { reportUserError } from "./user-error.js";
import { openAccountDialog } from "./account-dialog.js";
import { Schema } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { keymap } from "prosemirror-keymap";
import { baseKeymap } from "prosemirror-commands";
import { history, undo, redo } from "prosemirror-history";
import p1Url from "./assets/presets/p1.jpg";
import p2Url from "./assets/presets/p2.jpg";
import p3Url from "./assets/presets/p3.jpg";
import p4Url from "./assets/presets/p4.jpg";
import p5Url from "./assets/presets/p5.jpg";
import p6Url from "./assets/presets/p6.jpg";
import p7Url from "./assets/presets/p7.jpg";
import p8Url from "./assets/presets/p8.jpg";

const ASSETS = [
  {
    id: "p1",
    name: "花影黑白猫",
    src: p1Url,
    dimensions: {
      构图: "黑白猫正面半身居中，花叶从四周形成自然画框",
      光影: "柔和棚拍光均匀照亮面部，眼睛保留清晰高光",
      色调: "奶油米白、鼠尾草绿与暗粉花朵构成复古低饱和配色",
      材质: "细腻猫毛、做旧纸面与柔焦花瓣的触感对比",
      氛围: "端庄、安静，像一幅维多利亚时代的植物肖像",
    },
  },
  {
    id: "p2",
    name: "桃粉线描猫",
    src: p2Url,
    dimensions: {
      构图: "猫的背影与尾巴占据画面中心，线条向外散开形成流动轮廓",
      光影: "近乎纯黑背景上的桃粉色自发光线条，高反差边缘光",
      色调: "黑色底面与荧光桃粉形成极简双色关系",
      主体动作: "猫背对镜头坐立，尾巴自然垂下并略微弯曲",
      氛围: "神秘、俏皮，带数字霓虹与手绘涂鸦感",
    },
  },
  {
    id: "p3",
    name: "午后茶歇",
    src: p3Url,
    dimensions: {
      构图: "人物侧坐于桌前，茶具与甜点形成前景静物层次",
      光影: "均匀的平面化柔光，仅用少量色块区分明暗",
      色调: "珊瑚粉、奶油白与淡蓝构成高明度编辑配色",
      背景: "简化室内背景与留白，让人物和餐桌成为视觉中心",
      氛围: "轻松、优雅，带当代杂志插画的午后生活感",
    },
  },
  {
    id: "p4",
    name: "红调咖啡馆",
    src: p4Url,
    dimensions: {
      构图: "略高机位的人物环境肖像，桌面、绿植与空间形成多层叙事",
      光影: "室内窗光与暖色环境光混合，阴影自然柔和",
      色调: "砖红、酒红与植物绿形成浓郁互补",
      材质: "木桌、织物、陶器与茂密叶片呈现真实生活质感",
      氛围: "松弛、文艺，像独立咖啡馆里的纪录片瞬间",
    },
  },
  {
    id: "p5",
    name: "户外茶饮",
    src: p5Url,
    dimensions: {
      构图: "男性近景侧面饮用瓶装茶，产品与面部共同占据视觉中心",
      光影: "明亮自然日光塑造面部轮廓，背景虚化并带阳光散景",
      色调: "蜂蜜金、草木绿与肤色构成温暖商业色调",
      材质: "透明塑料瓶、胡须与户外草木形成清晰真实质感",
      氛围: "清爽、自然，具有夏日户外饮品广告的可信感",
    },
  },
  {
    id: "p6",
    name: "夏日旋转",
    src: p6Url,
    dimensions: {
      构图: "人物全身位于草地中央，旋转动作带出裙摆和身体的动态弧线",
      光影: "柔和阴天自然光，人物与草地保持轻盈低反差",
      色调: "鼠尾草绿、雾蓝与暖灰构成清新的自然色系",
      主体动作: "人物在草地上快速旋转，头发和衣摆形成明显运动模糊",
      氛围: "自由、轻快，像夏日记忆中一帧失焦的胶片",
    },
  },
  {
    id: "p7",
    name: "玻璃兰花",
    src: p7Url,
    dimensions: {
      类型: "透明玻璃雕塑感的三维植物艺术",
      构图: "兰花枝条斜向贯穿画面，花朵沿曲线疏密排列",
      色调: "玫瑰粉、紫红与透明高光构成单色渐变",
      材质: "强调透明玻璃、折射边缘与内部气泡般的晶莹质感",
      氛围: "精致、梦幻，兼具奢侈品视觉与数字艺术感",
    },
  },
  {
    id: "p8",
    name: "粉色柚光",
    src: p8Url,
    dimensions: {
      构图: "多格情绪板拼贴，水果切面、玻璃液体与色卡形成节奏",
      光影: "高亮透射光穿过果肉和玻璃，产生清透折射与柔和阴影",
      色调: "葡萄柚粉、珊瑚橙与冷白构成通透渐变",
      材质: "湿润果肉、磨砂玻璃、气泡与高光液体的感官组合",
      氛围: "酸甜、清爽，带香氛与美妆品牌的视觉实验感",
    },
  },
];

const assetById = new Map(ASSETS.map((asset) => [asset.id, asset]));
const assetByName = new Map(ASSETS.map((asset) => [asset.name, asset]));

const creationSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    text: { group: "inline" },
    image: {
      inline: true,
      atom: true,
      group: "inline",
      attrs: { assetId: {}, name: {}, src: {} },
      parseDOM: [
        {
          tag: "span[data-asset-id]",
          getAttrs: (dom) => ({
            assetId: dom.getAttribute("data-asset-id"),
            name: dom.getAttribute("data-name"),
            src: dom.getAttribute("data-src"),
          }),
        },
      ],
      toDOM(node) {
        return [
          "span",
          {
            class: "pm-image",
            "data-asset-id": node.attrs.assetId,
            "data-name": node.attrs.name,
            "data-src": node.attrs.src,
            title: `参考图：${node.attrs.name}`,
          },
          ["img", { src: node.attrs.src, alt: "" }],
          ["span", {}, node.attrs.name],
        ];
      },
    },
    keyword: {
      inline: true,
      atom: true,
      group: "inline",
      attrs: { title: {}, assetId: {} },
      parseDOM: [
        {
          tag: "span[data-dimension]",
          getAttrs: (dom) => ({
            title: dom.getAttribute("data-dimension"),
            assetId: dom.getAttribute("data-asset-id"),
          }),
        },
      ],
      toDOM(node) {
        return [
          "span",
          {
            class: "pm-keyword",
            "data-dimension": node.attrs.title,
            "data-asset-id": node.attrs.assetId,
            title: `维度：${node.attrs.title}`,
          },
          node.attrs.title,
        ];
      },
    },
  },
});

const imageNode = (asset) =>
  creationSchema.nodes.image.create({ assetId: asset.id, name: asset.name, src: asset.src });

const keywordNode = (assetId, title) =>
  creationSchema.nodes.keyword.create({ assetId, title });

function makeInitialDoc() {
  const p1 = assetById.get("p1");
  const p5 = assetById.get("p5");
  return creationSchema.nodes.doc.create(null, [
    creationSchema.nodes.paragraph.create(null, [
      creationSchema.text("融合 "),
      imageNode(p1),
      creationSchema.text(" 的 "),
      keywordNode("p1", "光影"),
      creationSchema.text(" 和 "),
      keywordNode("p1", "色调"),
      creationSchema.text(" 与 "),
      imageNode(p5),
      creationSchema.text(" 的 "),
      keywordNode("p5", "构图"),
      creationSchema.text("，创作一张夏日户外茶饮广告"),
    ]),
  ]);
}

let activeAssetId = "p1";
let view;
let graphOutputImage = "";
let graphOutputState = "idle";
let graphFrameId = 0;

function textBeforeCursor(state) {
  const selection = state.selection;
  if (!selection.empty || !selection.$head.parent.isTextblock) return null;
  return {
    text: selection.$head.parent.textBetween(0, selection.$head.parentOffset, "\n", "\n"),
    start: selection.$head.start(),
    end: selection.$head.pos,
  };
}

function smartPunctuation(punctuation) {
  return (state, dispatch, editorView) => {
    if (editorView?.composing) return false;
    const before = textBeforeCursor(state);
    if (!before) return false;

    const atIndex = before.text.lastIndexOf("@");
    if (atIndex >= 0) {
      const name = before.text.slice(atIndex + 1);
      const asset = name && !/\s/.test(name) ? assetByName.get(name) : null;
      if (asset) {
        if (dispatch) {
          const tr = state.tr.replaceWith(before.start + atIndex, before.end, imageNode(asset));
          if (punctuation !== "Enter") tr.insertText(punctuation);
          dispatch(tr.scrollIntoView());
          setActiveAsset(asset.id, `已识别 @${asset.name}`);
        }
        return true;
      }
    }

    const active = assetById.get(activeAssetId);
    const title = active
      ? Object.keys(active.dimensions).sort((a, b) => b.length - a.length).find((key) => before.text.endsWith(key))
      : null;
    if (title) {
      if (dispatch) {
        const tr = state.tr.replaceWith(before.end - title.length, before.end, keywordNode(active.id, title));
        if (punctuation !== "Enter") tr.insertText(punctuation);
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    return false;
  };
}

const punctuationKeys = {
  Space: smartPunctuation(" "),
  Enter: smartPunctuation("Enter"),
  ",": smartPunctuation(","),
  ".": smartPunctuation("."),
  "，": smartPunctuation("，"),
  "。": smartPunctuation("。"),
};

function serializeDoc(doc) {
  const paragraphs = [];
  const references = new Set();

  doc.forEach((paragraph) => {
    let output = "";
    paragraph.forEach((node) => {
      if (node.isText) {
        output += node.text;
        return;
      }
      if (node.type.name === "image") {
        references.add(node.attrs.assetId);
        output += `@${node.attrs.name}`;
        return;
      }
      if (node.type.name === "keyword") {
        const asset = assetById.get(node.attrs.assetId);
        const body = asset?.dimensions[node.attrs.title];
        output += body ? `【${node.attrs.title}】：${body}` : `【${node.attrs.title}】`;
      }
    });
    paragraphs.push(output);
  });

  const referenceIds = [...references];
  // 导入图（src 为 data: URL）作为上传参考图随请求发送；预设图仍走 referenceIds 由后端读盘。
  const referenceUploads = referenceIds
    .map((id) => assetById.get(id))
    .filter((asset) => asset && typeof asset.src === "string" && asset.src.startsWith("data:"))
    .map((asset) => ({ id: asset.id, dataUri: asset.src }));

  return { prompt: paragraphs.join("\n"), referenceIds, referenceUploads };
}

function usedDimensions(assetId) {
  const used = new Set();
  view.state.doc.descendants((node) => {
    if (node.type.name === "keyword" && node.attrs.assetId === assetId) used.add(node.attrs.title);
  });
  return used;
}

function graphSourcesFromDoc(doc) {
  const sources = new Map();
  const ensureSource = (assetId) => {
    const asset = assetById.get(assetId);
    if (!asset) return null;
    if (!sources.has(assetId)) sources.set(assetId, { asset, dimensions: new Set() });
    return sources.get(assetId);
  };

  doc.descendants((node) => {
    if (node.type.name === "image") ensureSource(node.attrs.assetId);
    if (node.type.name === "keyword") ensureSource(node.attrs.assetId)?.dimensions.add(node.attrs.title);
  });

  return [...sources.values()].map((source) => ({
    asset: source.asset,
    dimensions: [...source.dimensions],
  }));
}

function drawGraphConnections() {
  graphFrameId = 0;
  const canvas = document.getElementById("creation-graph");
  const svg = document.getElementById("graph-connections");
  const outputHandle = canvas.querySelector(".graph-output-handle");
  if (!canvas.clientWidth || !canvas.clientHeight || !outputHandle) return;

  const canvasRect = canvas.getBoundingClientRect();
  const outputRect = outputHandle.getBoundingClientRect();
  const outputX = outputRect.left + outputRect.width / 2 - canvasRect.left;
  const outputY = outputRect.top + outputRect.height / 2 - canvasRect.top;
  svg.setAttribute("viewBox", `0 0 ${canvas.clientWidth} ${canvas.clientHeight}`);
  svg.replaceChildren();

  canvas.querySelectorAll(".graph-dimension-handle").forEach((handle) => {
    const sourceRect = handle.getBoundingClientRect();
    const sourceX = sourceRect.left + sourceRect.width / 2 - canvasRect.left;
    const sourceY = sourceRect.top + sourceRect.height / 2 - canvasRect.top;
    const bend = Math.max(24, (outputX - sourceX) * 0.48);
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", `M ${sourceX} ${sourceY} C ${sourceX + bend} ${sourceY}, ${outputX - bend} ${outputY}, ${outputX} ${outputY}`);
    svg.appendChild(path);
  });
}

function scheduleGraphConnections() {
  if (graphFrameId) window.cancelAnimationFrame(graphFrameId);
  graphFrameId = window.requestAnimationFrame(drawGraphConnections);
}

function renderCreationGraph() {
  const sources = graphSourcesFromDoc(view.state.doc);
  const container = document.getElementById("graph-sources");
  const dimensionCount = sources.reduce((total, source) => total + source.dimensions.length, 0);
  container.replaceChildren();

  if (!sources.length) {
    const emptyNode = document.createElement("article");
    emptyNode.className = "graph-node graph-source-node is-empty";
    const kicker = document.createElement("span");
    kicker.className = "graph-node-kicker";
    kicker.textContent = "IMAGE INPUT";
    const title = document.createElement("strong");
    title.textContent = "添加一张参考图";
    emptyNode.append(kicker, title);
    container.appendChild(emptyNode);
  }

  sources.forEach(({ asset, dimensions }, index) => {
    const node = document.createElement("article");
    node.className = "graph-node graph-source-node";
    node.dataset.assetId = asset.id;

    const kicker = document.createElement("span");
    kicker.className = "graph-node-kicker";
    kicker.textContent = `IMAGE INPUT ${String(index + 1).padStart(2, "0")}`;

    const main = document.createElement("div");
    main.className = "graph-source-main";
    const identity = document.createElement("div");
    identity.className = "graph-source-identity";
    const image = document.createElement("img");
    image.src = asset.src;
    image.alt = "";
    const name = document.createElement("strong");
    name.textContent = asset.name;
    identity.append(image, name);

    const dimensionsWrap = document.createElement("div");
    dimensionsWrap.className = "graph-dimension-nodes";
    const visibleDimensions = dimensions.length ? dimensions : ["整图参考"];
    visibleDimensions.forEach((title) => {
      const dimensionNode = document.createElement("div");
      dimensionNode.className = `graph-dimension-node${dimensions.length ? "" : " is-reference"}`;
      const label = document.createElement("span");
      label.textContent = title;
      const handle = document.createElement("span");
      handle.className = "graph-handle graph-dimension-handle";
      handle.setAttribute("aria-hidden", "true");
      dimensionNode.append(label, handle);
      dimensionsWrap.appendChild(dimensionNode);
    });
    main.append(identity, dimensionsWrap);
    node.append(kicker, main);
    container.appendChild(node);
  });

  document.getElementById("graph-summary").textContent = `${sources.length} 图 · ${dimensionCount} 维度`;
  const relation = sources
    .map(({ asset, dimensions }) => `${asset.name}的${dimensions.length ? dimensions.join("、") : "整图"}`)
    .join("；");
  document.getElementById("creation-graph").setAttribute("aria-label", `${relation || "等待参考图"}，共同生成新图`);

  const outputNode = document.getElementById("graph-output-node");
  const outputMark = document.getElementById("graph-output-mark");
  const outputImage = document.getElementById("graph-output-image");
  const outputTitle = document.getElementById("graph-output-title");
  const outputMeta = document.getElementById("graph-output-meta");
  outputNode.classList.remove("is-loading", "is-complete", "is-error");
  outputNode.classList.toggle(`is-${graphOutputState}`, graphOutputState !== "idle");

  const outputCopy = {
    idle: ["生成新图", "等待节点输入"],
    loading: ["正在生成", "节点已发送至模型"],
    complete: ["AI 新作 · 已入库", "生成节点完成"],
    error: ["生成未完成", "调整节点后可重试"],
  }[graphOutputState];
  [outputTitle.textContent, outputMeta.textContent] = outputCopy;
  outputImage.hidden = !graphOutputImage;
  outputMark.hidden = Boolean(graphOutputImage);
  if (graphOutputImage) outputImage.src = graphOutputImage;
  else outputImage.removeAttribute("src");
  scheduleGraphConnections();
}

function setActiveAsset(assetId, message = "已切换当前参考图") {
  const asset = assetById.get(assetId);
  if (!asset) return;
  activeAssetId = assetId;
  document.querySelectorAll(".asset-card").forEach((card) => {
    card.classList.toggle("is-active", card.dataset.id === assetId);
  });
  document.getElementById("active-asset-name").textContent = asset.name;
  document.getElementById("editor-state").textContent = message;
  renderDimensions();
}

function renderDimensions() {
  const container = document.getElementById("dimension-list");
  const asset = assetById.get(activeAssetId);
  const used = usedDimensions(activeAssetId);
  container.replaceChildren();

  const titles = Object.keys(asset.dimensions);
  if (!titles.length) {
    // 导入图没有反推维度，整图作为参考
    const hint = document.createElement("p");
    hint.className = "dimension-empty";
    hint.textContent = "导入图暂无反推维度，整图作为参考";
    container.appendChild(hint);
    return;
  }
  titles.forEach((title) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `dimension-button${used.has(title) ? " is-used" : ""}`;
    button.textContent = title;
    button.title = asset.dimensions[title];
    button.addEventListener("click", () => insertDimension(title));
    container.appendChild(button);
  });
}

function updateDerivedUI() {
  const { referenceIds } = serializeDoc(view.state.doc);
  document.getElementById("editor-state").textContent = `${referenceIds.length} 张参考图 · ${view.state.doc.content.size} 个文档单位`;
  renderDimensions();
  renderCreationGraph();
}

function insertAsset(assetId) {
  const asset = assetById.get(assetId);
  if (!asset) return;
  const tr = view.state.tr.replaceSelectionWith(imageNode(asset)).scrollIntoView();
  view.dispatch(tr);
  view.focus();
  setActiveAsset(assetId, `已在当前光标插入「${asset.name}」`);
}

function insertDimension(title) {
  const asset = assetById.get(activeAssetId);
  if (!asset) return;
  const alreadyUsed = usedDimensions(activeAssetId).has(title);
  if (alreadyUsed) {
    document.getElementById("editor-state").textContent = `「${title}」已在文稿中，可选中后退格删除`;
    view.focus();
    return;
  }
  view.dispatch(view.state.tr.replaceSelectionWith(keywordNode(activeAssetId, title)).scrollIntoView());
  view.focus();
  document.getElementById("editor-state").textContent = `已插入「${asset.name} / ${title}」`;
}

view = new EditorView(document.getElementById("board-editor"), {
  state: EditorState.create({
    doc: makeInitialDoc(),
    plugins: [
      history(),
      keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
      keymap(punctuationKeys),
      keymap(baseKeymap),
    ],
  }),
  dispatchTransaction(transaction) {
    view.updateState(view.state.apply(transaction));
    if (transaction.docChanged && graphOutputState === "complete") {
      graphOutputImage = "";
      graphOutputState = "idle";
    }
    updateDerivedUI();
  },
  handleClickOn(_view, _pos, node) {
    if (node.type.name === "image") setActiveAsset(node.attrs.assetId, `当前参考图：${node.attrs.name}`);
    return false;
  },
});

document.getElementById("editor-wrap").addEventListener("click", (event) => {
  // ProseMirror 会根据正文里的点击位置自行更新选区；再次 focus 会把它拉回旧位置。
  if (event.target.closest(".ProseMirror, .editor-meta")) return;
  view.focus();
});

const assetGrid = document.getElementById("asset-grid");
const dimensionList = document.getElementById("dimension-list");

function preserveEditorSelection(event) {
  if (event.button === 0 && event.target.closest("button")) event.preventDefault();
}

// 鼠标按下按钮时不先夺走编辑器焦点，click 仍照常插入到当前选区；键盘操作不受影响。
assetGrid.addEventListener("mousedown", preserveEditorSelection);
dimensionList.addEventListener("mousedown", preserveEditorSelection);

assetGrid.addEventListener("click", (event) => {
  const card = event.target.closest(".asset-card");
  if (card) insertAsset(card.dataset.id);
});

const generateButton = document.getElementById("generate-image");
const generationResult = document.getElementById("generation-result");
const generationPlaceholder = document.getElementById("generation-placeholder");
const generationStatus = document.getElementById("generation-status");
const providerStatus = document.getElementById("provider-status");
const generatedImage = document.getElementById("generated-image");
const windowAssetCount = document.getElementById("window-asset-count");
const paneAssetCount = document.getElementById("pane-asset-count");
const windowsDownload = document.getElementById("windows-download");
const DEMO_COMPLETED_KEY = "bowerbird.websiteDemoCompleted";
let demoDailyLimit = 3;
let demoCurrentDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
let displayedAssetCount = ASSETS.length;
let imageService = null;

function readDemoUsage() {
  try {
    const raw = window.localStorage.getItem(DEMO_COMPLETED_KEY);
    if (!raw) return { day: demoCurrentDay, count: 0 };
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.day === demoCurrentDay && Number.isFinite(parsed.count)) {
        return { day: demoCurrentDay, count: Math.max(0, Math.floor(parsed.count)) };
      }
    } catch {
      const legacyDate = new Date(raw);
      if (!Number.isNaN(legacyDate.getTime())) {
        const legacyDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(legacyDate);
        if (legacyDay === demoCurrentDay) return { day: demoCurrentDay, count: 1 };
      }
    }
  } catch {
    // localStorage 不可用时，服务端的 IP 限额仍会生效。
  }
  return { day: demoCurrentDay, count: 0 };
}

function writeDemoUsage(count) {
  try {
    window.localStorage.setItem(DEMO_COMPLETED_KEY, JSON.stringify({ day: demoCurrentDay, count }));
  } catch {
    // 服务端额度仍是最终约束，localStorage 只负责同步当前浏览器的界面。
  }
}

function hasCompletedDemo() {
  return readDemoUsage().count >= demoDailyLimit;
}

function recordDemoUse(authoritativeRemaining) {
  const usage = readDemoUsage();
  const count = Number.isFinite(authoritativeRemaining)
    ? Math.max(0, demoDailyLimit - Math.max(0, Math.floor(authoritativeRemaining)))
    : Math.min(demoDailyLimit, usage.count + 1);
  writeDemoUsage(count);
  return Math.max(0, demoDailyLimit - count);
}

function markDemoLimitReached() {
  writeDemoUsage(demoDailyLimit);
  generateButton.hidden = true;
  generateButton.disabled = true;
  generateButton.dataset.state = "complete";
}

function showDemoLimitReached() {
  markDemoLimitReached();
  showGenerationMessage("下载 Bowerbird，继续使用完整创作与自动入库流程", "");
}

function addGeneratedAsset(imageUrl) {
  const card = document.createElement("article");
  card.className = "asset-card generated-asset";
  card.setAttribute("aria-label", "刚刚生成并自动入库的作品");

  const image = document.createElement("img");
  image.src = imageUrl;
  image.alt = "刚刚生成并自动入库的作品";

  const name = document.createElement("span");
  name.textContent = "AI 新作 · 已入库";

  const badge = document.createElement("i");
  badge.textContent = "✨ NEW";

  card.append(image, name, badge);
  assetGrid.prepend(card);
  displayedAssetCount += 1;
  windowAssetCount.textContent = String(displayedAssetCount);
  paneAssetCount.textContent = String(displayedAssetCount);
  return card;
}

// —— 用户导入素材（v2：拖拽到瀑布流 + 点击导入）——
const importInput = document.getElementById("import-input");
const importButton = document.getElementById("import-button");
const MAX_REFERENCES = 8;
let uploadSeq = 0;

function blobToDataUri(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取失败"));
    reader.readAsDataURL(blob);
  });
}

// canvas 压缩到长边 1536px、JPEG q0.82；处理 EXIF 方向。无 createImageBitmap 时回退原图 dataURL。
async function fileToDataUri(file) {
  const maxEdge = 1536;
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (blob && blob.size > 0) return blobToDataUri(blob);
  }
  return blobToDataUri(file);
}

// 导入图命名：取文件名去扩展名、限长；与已有名（含预设）冲突时追加序号，绝不覆盖预设。
function uniqueUploadName(rawName) {
  const base = (rawName || "").trim().replace(/\.[a-zA-Z0-9]+$/, "").slice(0, 16) || "我的素材";
  if (!assetByName.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base} ${index}`;
    if (!assetByName.has(candidate)) return candidate;
  }
}

function addUploadAsset(asset) {
  assetById.set(asset.id, asset);
  assetByName.set(asset.name, asset);
  const card = document.createElement("button");
  card.type = "button";
  card.className = "asset-card is-upload";
  card.dataset.id = asset.id;
  card.setAttribute("aria-label", `插入导入素材 ${asset.name}`);
  const image = document.createElement("img");
  image.src = asset.src;
  image.alt = asset.name;
  const name = document.createElement("span");
  name.textContent = asset.name;
  const badge = document.createElement("i");
  badge.textContent = "导入";
  card.append(image, name, badge);
  assetGrid.prepend(card);
  displayedAssetCount += 1;
  windowAssetCount.textContent = String(displayedAssetCount);
  paneAssetCount.textContent = String(displayedAssetCount);
}

async function importFile(file) {
  if (!file || !file.type.startsWith("image/")) return;
  if (serializeDoc(view.state.doc).referenceIds.length >= MAX_REFERENCES) {
    document.getElementById("editor-state").textContent = `最多 ${MAX_REFERENCES} 张参考图，请先在文稿中删掉一些`;
    return;
  }
  try {
    const dataUri = await fileToDataUri(file);
    const id = `u${uploadSeq}`;
    uploadSeq += 1;
    const name = uniqueUploadName(file.name);
    addUploadAsset({ id, name, src: dataUri, dimensions: {} });
    document.getElementById("editor-state").textContent = `已导入「${name}」，点击可插入创作板`;
  } catch {
    document.getElementById("editor-state").textContent = "导入失败，请换一张图片";
  }
}

if (importButton) {
  importButton.addEventListener("mousedown", preserveEditorSelection);
  importButton.addEventListener("click", () => importInput && importInput.click());
}
if (importInput) {
  importInput.addEventListener("change", () => {
    const files = Array.from(importInput.files || []);
    files.forEach(importFile);
    importInput.value = "";
  });
}

// 拖拽到瀑布流（仅接受文件型拖拽，忽略页内图片拖拽产生的 URL 型 dataTransfer）
let dragDepth = 0;
function hasFileTransfer(event) {
  return Boolean(event.dataTransfer && Array.from(event.dataTransfer.types || []).includes("Files"));
}
assetGrid.addEventListener("dragenter", (event) => {
  if (!hasFileTransfer(event)) return;
  event.preventDefault();
  dragDepth += 1;
  assetGrid.classList.add("is-dragover");
});
assetGrid.addEventListener("dragover", (event) => {
  if (!hasFileTransfer(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
});
assetGrid.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) assetGrid.classList.remove("is-dragover");
});
assetGrid.addEventListener("drop", (event) => {
  const files = event.dataTransfer && event.dataTransfer.files;
  if (!files || !files.length) return;
  event.preventDefault(); // 阻止浏览器打开图片
  dragDepth = 0;
  assetGrid.classList.remove("is-dragover");
  Array.from(files)
    .filter((file) => file.type.startsWith("image/"))
    .forEach(importFile);
});

function showGenerationMessage(title, detail, state = "ready") {
  if (!generationStatus) {
    // Current pages use the graph for normal progress, but failures still need
    // a readable explanation next to the generation action.
    let feedback = document.getElementById("generation-feedback");
    if (!feedback && state === "error") {
      feedback = document.createElement("p");
      feedback.id = "generation-feedback";
      feedback.className = "generation-feedback";
      feedback.setAttribute("role", "status");
      generationResult.append(feedback);
    }
    if (feedback) {
      feedback.hidden = state !== "error";
      feedback.replaceChildren(state === "error" ? `${title}。` : "", state === "error" ? detail || "" : "");
    }
    return;
  }
  generationResult.classList.toggle("is-loading", state === "loading");
  generationResult.classList.toggle("is-error", state === "error");
  generationPlaceholder.hidden = false;
  generationStatus.textContent = title;
  providerStatus.replaceChildren(detail || "");
  providerStatus.hidden = !detail;
}

function applyDownloadConfig(url) {
  if (typeof url !== "string" || !url.startsWith("https://")) return;
  windowsDownload.href = url;
  windowsDownload.removeAttribute("aria-disabled");
  windowsDownload.classList.remove("is-disabled");
}

// Bowerbird account integration（自 app.js v1 移植并升级微信扫码登录）：
// SUPABASE_URL 在服务端配置时，允许微信扫码 / 邮箱魔法链接登录，生成走共享云积分；
// 未配置或未登录时保持每 IP 体验额度路径。
const accountState = document.getElementById("account-state");
const accountEntries = document.querySelectorAll("[data-account-open]");
const signupOffer = document.getElementById("signup-offer");
for (const bubble of document.querySelectorAll(".offer-bubble")) {
  bubble.addEventListener("animationend", () => { bubble.dataset.introduced = ""; }, { once: true });
}
let supabaseClient = null;
let accountUnavailable = false;
let supabaseAccessToken = null;
let supabaseEmail = null;
const accountGenerationUI = createAccountGenerationUI({
  button: generateButton,
  readInput: () => {
    const { prompt, referenceIds, referenceUploads } = serializeDoc(view.state.doc);
    return { prompt, referenceIds, referenceUploads };
  },
  token: () => supabaseAccessToken,
  cloudUrl: () => imageService.supabaseUrl,
  show: showGenerationMessage,
  updateGraph(state) {
    graphOutputState = state;
    renderCreationGraph();
  },
  displayImage(url) {
    const card = addGeneratedAsset(url);
    generatedImage.src = url;
    generatedImage.hidden = false;
    graphOutputImage = url;
    renderCreationGraph();
    return () => {
      card.remove();
      displayedAssetCount -= 1;
      paneAssetCount.textContent = windowAssetCount.textContent = String(displayedAssetCount);
      if (generatedImage.src === url) {
        generatedImage.hidden = true;
        generatedImage.removeAttribute("src");
      }
      if (graphOutputImage === url) {
        graphOutputImage = "";
        graphOutputState = "idle";
        renderCreationGraph();
      }
    };
  },
});
let supabaseDisplayName = null;

function hasSupabaseAuth() {
  return Boolean(supabaseClient && imageService?.supabaseUrl);
}

async function initSupabaseAuth() {
  if (!window.supabase || !imageService?.supabaseUrl) return;
  try {
    supabaseClient = window.supabase.createClient(
      imageService.supabaseUrl,
      imageService.supabasePublishableKey || imageService.supabaseAnonKey || "anon",
      { auth: { persistSession: true, autoRefreshToken: true, flowType: "pkce" } },
    );
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) throw error;
    supabaseAccessToken = data.session?.access_token || null;
    accountGenerationUI.updateOwner(data.session);
    supabaseEmail = data.session?.user?.email || null;
    supabaseDisplayName = data.session?.user?.user_metadata?.nickname || null;
    if (supabaseClient && window.supabase && supabaseClient.auth) {
      supabaseClient.auth.onAuthStateChange((_event, session) => {
        if (Boolean(supabaseAccessToken) !== Boolean(session)) activeAccountDialog?.close();
        supabaseAccessToken = session?.access_token || null;
        accountGenerationUI.updateOwner(session);
        supabaseEmail = session?.user?.email || null;
        supabaseDisplayName = session?.user?.user_metadata?.nickname || null;
        renderAccountState();
      });
    }
    renderAccountState();
  } catch {
    accountUnavailable = true;
    if (accountState) {
      accountState.hidden = false;
      accountState.textContent = "账号会话未能恢复，请刷新页面";
    }
    supabaseClient = null;
  }
}

function renderAccountState() {
  if (signupOffer) signupOffer.hidden = accountUnavailable || Boolean(supabaseAccessToken);
  for (const entry of accountEntries) {
    if (entry.hasAttribute("data-register-incentive")) {
      entry.hidden = Boolean(supabaseAccessToken);
    } else {
      entry.hidden = false;
      entry.textContent = supabaseAccessToken ? "我的账号" : "登录 / 注册";
    }
    entry.onclick = () => showAccountLoginMenu("register");
  }
  if (!accountState) return;
  if (!hasSupabaseAuth()) {
    accountState.hidden = true;
    return;
  }
  accountState.hidden = false;
  if (supabaseAccessToken) {
    accountState.textContent = `已登录 · ${supabaseDisplayName || supabaseEmail || "账号"}`;
    accountState.title = "已登录，使用云端积分生成；点击可退出";
    accountState.onclick = async () => {
      await supabaseClient?.auth.signOut();
    };
  } else {
    accountState.textContent = "登录后使用云端积分";
    accountState.title = "微信扫码或邮箱登录，积分随账号跨官网与桌面使用";
    accountState.onclick = () => showAccountLoginMenu();
  }
}

const WECHAT_LOGIN_STATE_KEY = "bowerbird.wechatLoginState";
const SUPABASE_FUNCTION_REGION = "ap-northeast-1";
let activeAccountDialog;

function showAccountLoginMenu(initialMode = "login") {
  if (activeAccountDialog?.open) return;
  activeAccountDialog = openAccountDialog({
    initialMode,
    user: supabaseAccessToken ? supabaseDisplayName || supabaseEmail || "已登录" : null,
    available: hasSupabaseAuth(),
    sendEmail: async (email, mode) => {
      const { error } = await supabaseClient.auth.signInWithOtp({
        email,
        // The original demo login accepts first-time users. In the header,
        // creating an account is a separate, explicit choice.
        options: { shouldCreateUser: mode === "register" || initialMode === "login", emailRedirectTo: window.location.origin },
      });
      if (error) throw new Error(reportUserError(error, mode === "register"
        ? "注册邮件未能发送，请稍后重试。" : "登录邮件未能发送，请稍后重试。"));
    },
    startWechat: startWechatLogin,
    signOut: async () => {
      const { error } = await supabaseClient.auth.signOut();
      if (error) throw new Error(reportUserError(error, "退出登录未完成，请稍后重试。"));
    },
  });
}

// 微信扫码登录：state 存 sessionStorage 由 /wechat-callback 中转页校验（CSRF 防护）。
async function startWechatLogin() {
  const supabaseUrl = imageService?.supabaseUrl;
  const publishableKey = imageService?.supabasePublishableKey || imageService?.supabaseAnonKey;
  if (!supabaseUrl || !publishableKey) {
    throw new Error("微信登录暂不可用");
  }
  const random = crypto.randomUUID().replace(/-/g, "");
  const state = `web_${random}`;
  try {
    window.sessionStorage.removeItem("bowerbird.wechatLoginReturnTo");
    window.sessionStorage.setItem(WECHAT_LOGIN_STATE_KEY, state);
  } catch {
    // 隐私模式下 sessionStorage 不可用时仍可发起，仅失去回调端校验。
  }
  try {
    const response = await fetch(
      `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/wechat-login?forceFunctionRegion=${SUPABASE_FUNCTION_REGION}&state=${encodeURIComponent(state)}`,
      { headers: { Accept: "application/json", apikey: publishableKey } },
    );
    const payload = await response.json();
    if (!response.ok || !payload.qrconnect_url) {
      throw Object.assign(new Error(payload?.error?.message || "微信登录暂不可用"), { status: response.status, code: payload?.error?.code });
    }
    window.location.href = payload.qrconnect_url;
  } catch (error) {
    try { window.sessionStorage.removeItem(WECHAT_LOGIN_STATE_KEY); } catch { /* 忽略 */ }
    throw new Error(reportUserError(error, "微信登录暂不可用，请稍后重新扫码。"));
  }
}


async function loadImageService() {
  if (window.location.protocol === "file:") {
    showGenerationMessage("当前是静态预览", "请打开 Bowerbird 官网在线体验，或使用桌面应用继续创作。");
    return;
  }

  try {
    const response = await fetch("/api/image-config", { headers: { Accept: "application/json" } });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "生成服务不可用");
    imageService = payload;
    if (payload.supabaseUrl) {
      if (!await loadAccountSDK()) {
        accountUnavailable = true;
        if (accountState) {
          accountState.hidden = false;
          accountState.textContent = "账号组件加载失败，请刷新页面";
        }
      }
      await initSupabaseAuth();
      if (accountUnavailable) return;
    }
    applyDownloadConfig(payload.windowsDownloadUrl);
    demoDailyLimit = Number.isFinite(payload.trialLimit) ? payload.trialLimit : 3;
    demoCurrentDay = payload.trialDay || demoCurrentDay;
    if (accountGenerationUI.owner) {
      showGenerationMessage("Bowerbird Cloud 已就绪", "使用当前账号的云端积分生成图片", "ready");
      return;
    }
    if (hasCompletedDemo()) {
      showDemoLimitReached();
      return;
    }
    const detail = payload.configured
      ? `每位访客每日可体验 ${demoDailyLimit} 次 · 支持导入自己的图作为参考`
      : "在线创作暂不可用，请稍后再试，或使用桌面应用继续创作。";
    showGenerationMessage(payload.configured ? `${payload.label} 已就绪` : "在线创作暂不可用", detail, payload.configured ? "ready" : "error");
  } catch {
    showGenerationMessage("未连接到生成服务", "请检查网络后刷新页面，或使用桌面应用继续创作。", "error");
  }
}

generateButton.addEventListener("click", async () => {
  if (accountUnavailable || accountGenerationUI.active) return;
  if (!accountGenerationUI.owner && hasCompletedDemo()) {
    showDemoLimitReached();
    return;
  }
  if (window.location.protocol === "file:") {
    showGenerationMessage("当前预览无法生成图片", "请打开 Bowerbird 官网在线体验，或使用桌面应用继续创作。", "error");
    return;
  }

  const { prompt, referenceIds, referenceUploads } = serializeDoc(view.state.doc);
  if (accountGenerationUI.owner) {
    await accountGenerationUI.run({ prompt, referenceIds, referenceUploads });
    return;
  }
  if (!prompt.trim()) {
    showGenerationMessage("先写下你的创作意图", "描述你想要的画面后再开始创作。", "error");
    view.focus();
    return;
  }

  generateButton.disabled = true;
  generateButton.querySelector("span").textContent = "生成中…";
  generatedImage.hidden = true;
  graphOutputImage = "";
  graphOutputState = "loading";
  renderCreationGraph();
  showGenerationMessage(
    `正在调用 ${imageService?.label || "图像模型"}`,
    `发送 ${referenceIds.length} 张参考图，请保持页面开启`,
    "loading",
  );

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 135000);

  try {
    const response = await fetch("/api/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ prompt, referenceIds, referenceUploads }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 429) {
        graphOutputState = "error";
        renderCreationGraph();
        showDemoLimitReached();
        return;
      }
      if (response.status === 402) {
        graphOutputState = "error";
        renderCreationGraph();
        const recharge = document.createElement("a");
        recharge.href = "/pricing/#recharge";
        recharge.textContent = "前往官网充值 Bcoin";
        recharge.style.textDecoration = "underline";
        showGenerationMessage("云端积分不足", recharge, "error");
        return;
      }
      throw Object.assign(new Error(payload.error?.message || (typeof payload.error === "string" ? payload.error : "生成未完成")), { status: response.status, code: payload.error?.code });
    }
    if (!payload.image) throw new Error("服务未返回图片");

    addGeneratedAsset(payload.image);
    generatedImage.src = payload.image;
    generatedImage.hidden = false;
    graphOutputImage = payload.image;
    graphOutputState = "complete";
    renderCreationGraph();
    const remaining = recordDemoUse(payload.trialRemaining);
    if (remaining === 0) showDemoLimitReached();
    else showGenerationMessage("生成完成，已自动入库", `新作品已进入左侧素材库 · 今日还可体验 ${remaining} 次`);
    imageService = { ...imageService, label: payload.providerLabel || imageService?.label };
  } catch (error) {
    const message = reportUserError(error, "请稍后确认结果，或使用桌面应用继续创作。");
    graphOutputState = "error";
    renderCreationGraph();
    showGenerationMessage("暂未获得生成结果", message, "error");
  } finally {
    window.clearTimeout(timeoutId);
    if (!hasCompletedDemo()) {
      generateButton.hidden = false;
      generateButton.disabled = false;
      generateButton.querySelector("span").textContent = "创作图片";
    }
  }
});

const menuToggle = document.getElementById("menu-toggle");
const siteNav = document.getElementById("site-nav");
menuToggle.addEventListener("click", () => {
  const open = siteNav.classList.toggle("is-open");
  menuToggle.setAttribute("aria-expanded", String(open));
});
siteNav.querySelectorAll("a").forEach((link) => {
  link.addEventListener("click", () => {
    siteNav.classList.remove("is-open");
    menuToggle.setAttribute("aria-expanded", "false");
  });
});

document.documentElement.classList.add("js");

const revealObserver = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add("is-visible");
        revealObserver.unobserve(entry.target);
      }
    });
  },
  { threshold: 0.08 },
);
document.querySelectorAll(".reveal").forEach((element) => revealObserver.observe(element));

// 视频 data-src 懒加载：进入视口前不下载；muted+playsinline 下 play() 仍可能被拒，静默忽略。
const lazyVideoObserver = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const video = entry.target;
      lazyVideoObserver.unobserve(video);
      if (video.src) return;
      video.src = video.dataset.src;
      video.play().catch(() => {});
    });
  },
  { rootMargin: "200px" },
);
document.querySelectorAll("video[data-src]").forEach((video) => lazyVideoObserver.observe(video));

window.addEventListener("resize", scheduleGraphConnections);

updateDerivedUI();
generateButton.disabled = true;
loadImageService().finally(() => {
  if (!hasSupabaseAuth()) renderAccountState();
  if (!accountUnavailable && !accountGenerationUI.active && (accountGenerationUI.owner || !hasCompletedDemo())) generateButton.disabled = false;
});
