import assert from "node:assert/strict";
import { test } from "node:test";
import {
    buildExportResolutionOptions,
    normalizeExportDimensions,
    resolveFirstSlotResolution,
} from "../src/lib/sequenceExportResolution.ts";

const dims = (width, height) => ({ width, height });
const sizes = source => buildExportResolutionOptions(source).map(({ width, height }) => [width, height]);

test("横屏档位保留比例，默认项去除重复的 1080p", () => {
    const source = dims(1920, 1080);
    assert.deepEqual(buildExportResolutionOptions(source)[0], { id: "source", ...source, label: "默认 · 1920×1080" });
    assert.deepEqual(sizes(source), [[1920, 1080], [852, 480], [1280, 720], [2560, 1440], [3840, 2160]]);
});

test("竖屏以宽为短边，保留方向", () => {
    assert.deepEqual(sizes(dims(1080, 1920)), [[1080, 1920], [480, 852], [720, 1280], [1440, 2560], [2160, 3840]]);
});

test("方图和非标 AI 尺寸按各自比例生成档位", () => {
    assert.deepEqual(sizes(dims(720, 720)), [[720, 720], [480, 480], [1080, 1080], [1440, 1440], [2160, 2160]]);
    assert.deepEqual(sizes(dims(832, 480)), [[832, 480], [1248, 720], [1872, 1080], [2496, 1440], [3744, 2160]]);
});

test("归一化限制最大边、向下取偶数并拒绝无效输入", () => {
    assert.deepEqual(normalizeExportDimensions(1921, 1081), dims(1920, 1080));
    assert.deepEqual(normalizeExportDimensions(16384, 9217), dims(8192, 4608));
    assert.deepEqual(normalizeExportDimensions(2, 16384), dims(2, 8192));
    for (const width of [null, undefined, -1, 1, 2.5, Infinity, NaN, 0x100000000]) {
        assert.equal(normalizeExportDimensions(width, 480), null);
    }
});

test("多个宽幅档位达到上限后只展示一种尺寸", () => {
    assert.deepEqual(sizes(dims(8192, 120)), [[8192, 120]]);
    assert.deepEqual(sizes(dims(1920, 120)), [[1920, 120], [7680, 480], [8192, 512]]);
});

test("时间线顺序、引用图与后备尺寸决定默认分辨率", () => {
    const assets = new Map([
        ["tall", dims(1081, 1921)],
        ["wide", dims(832, 480)],
        ["broken", dims(1, 480)],
    ]);
    const pending = { assetId: null };
    const ready = { assetId: "tall", referenceAssetId: "wide" };
    assert.deepEqual(resolveFirstSlotResolution([pending, ready], assets), dims(1080, 1920));
    assert.deepEqual(resolveFirstSlotResolution([{ ...pending, referenceAssetId: "wide" }, ready], assets), dims(832, 480));
    assert.deepEqual(resolveFirstSlotResolution([{ ...ready, assetId: "broken" }, ready], assets), dims(1080, 1920));
    assert.deepEqual(resolveFirstSlotResolution([pending], assets, dims(721, 1281)), dims(720, 1280));
    assert.deepEqual(resolveFirstSlotResolution([pending], assets, dims(1, 2)), dims(1280, 720));
});
