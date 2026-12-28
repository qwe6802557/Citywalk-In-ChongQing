import path from 'node:path';
import process from 'node:process';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, meshopt, prune, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';

/**
 * 将 Blender 5.1 导出的原始重庆区块 GLB 执行顶点焊接、去重清理与 Meshopt 硬件友好压缩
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
  await document.transform(
    dedup(),
    weld(),
    prune(),
    meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  );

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
