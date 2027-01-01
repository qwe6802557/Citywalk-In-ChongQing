import path from 'node:path';
import process from 'node:process';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { dedup, prune, quantize, reorder, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';

/** 仅允许在 prune 中保留运行时 CanvasTexture 采样所需 UV 的材质名白名单 */
const PRESERVED_UV_MATERIALS = new Set(['Mat_JFB_ClockGlow']);

/** 1800m 大跨度路网、跨江桥面、碰撞与混凝土路缘挡墙保留 Float32 顶点精度，避免 14-bit 量化撕开接缝或产生视觉/物理高差 */
const HIGH_PRECISION_POSITION_NODES = new Set([
  'Vis_Roads_Yuzhong',
  'Vis_Bridges_Yuzhong',
  'Col_Roads_Bridges',
  'Vis_Bridge_Piers',
]);

/**
 * 将 Blender 导出的原始重庆区块 GLB 执行焊接、精准裁剪与 Meshopt 硬件友好压缩：
 * - 无关资产仍按标准 prune() 清理全部未引用属性，仅白名单材质保留运行时 TEXCOORD_0
 * - 全城建筑/地形/地标保持 14-bit 量化高压缩，仅道路视觉与碰撞节点保留 Float32 位置精度并继续走 Meshopt 字节压缩
 * 用法: npm run asset:optimize -- <input.glb> <output.glb>
 */
async function optimizeGlbChunk(inputPath, outputPath) {
  await MeshoptEncoder.ready;

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      'meshopt.encoder': MeshoptEncoder,
    });

  const document = await io.read(inputPath);
  await document.transform(dedup(), weld());

  // 在 weld 完成顶点合并后、prune 清理前快照白名单材质 UV，确保索引与顶点数严格一致
  const savedUvs = [];
  for (const mesh of document.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const matName = prim.getMaterial()?.getName();
      if (!matName || !PRESERVED_UV_MATERIALS.has(matName)) {
        continue;
      }
      const uv = prim.getAttribute('TEXCOORD_0');
      if (uv) {
        savedUvs.push({ prim, array: new Float32Array(uv.getArray()), type: uv.getType() });
      }
    }
  }

  await document.transform(prune());

  for (const item of savedUvs) {
    const restored = document.createAccessor().setType(item.type).setArray(item.array);
    item.prim.setAttribute('TEXCOORD_0', restored);
  }

  await document.transform(reorder({ encoder: MeshoptEncoder, target: 'size' }));

  // 在 reorder 完成索引重排后快照道路与碰撞网格精确 Float32 位置，避免全场景无差别放弃量化压缩
  const savedPositions = [];
  for (const node of document.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || !HIGH_PRECISION_POSITION_NODES.has(node.getName())) {
      continue;
    }
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) {
        throw new Error(`高精度节点 ${node.getName()} 缺少 POSITION 属性`);
      }
      savedPositions.push({
        node,
        prim,
        array: new Float32Array(pos.getArray()),
        translation: [...node.getTranslation()],
        scale: [...node.getScale()],
      });
    }
  }

  await document.transform(quantize({ pattern: /.*/, patternTargets: /.*/ }));

  for (const item of savedPositions) {
    const quantizedPos = item.prim.getAttribute('POSITION');
    const exactPos = document.createAccessor().setType('VEC3').setArray(item.array);
    item.prim.setAttribute('POSITION', exactPos);
    quantizedPos?.dispose();
    item.node.setTranslation(item.translation);
    item.node.setScale(item.scale);
  }

  document
    .createExtension(EXTMeshoptCompression)
    .setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });

  await io.write(outputPath, document);
  console.log(`[asset-pipeline] Optimized chunk written to: ${outputPath}`);
}

const [, , rawInput, rawOutput] = process.argv;
if (!rawInput || !rawOutput) {
  console.error('Usage: node optimize-chunk.mjs <input.glb> <output.glb>');
  process.exit(1);
}

const baseDir = process.env.INIT_CWD ?? process.cwd();
await optimizeGlbChunk(path.resolve(baseDir, rawInput), path.resolve(baseDir, rawOutput));
