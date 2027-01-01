import * as THREE from 'three';

/**
 * 构建解放碑铭文竖匾与四面标准钟共享图集纹理（复用 Mat_JFB_ClockGlow 单材质批次）：
 * - 左区 u∈[0.04,0.20], v_gltf∈[0.02,0.98]：1:1 比例竖排「人民解放纪念碑」碑匾（高宽比 6:1）
 * - 右下圆区 center=(0.66,0.66), r=0.28（glTF UV）：标准钟 60 分刻度环与 12 整点层次表盘
 * - 右上区 u∈[0.40,0.96], v_gltf∈[0.04,0.28]：纯白采样区供碑顶灯标及默认未展开面使用
 */
export function createJiefangbeiClockPlaqueTexture(): THREE.CanvasTexture {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法创建解放碑铭文与钟面纹理离屏画布上下文');
  }

  // 全幅纯白基底确保右上角默认采样区 (0.75, 0.15) 在任意 Mip 层级均无串色
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);

  drawVerticalMonumentPlaque(ctx, size);
  drawClockDialAtlas(ctx, size);

  const tex = new THREE.CanvasTexture(canvas);
  // glTF 2.0 导出顶点 UV 以左上角为 (0,0)，关闭 flipY 与 Canvas 坐标系严格对齐
  tex.flipY = false;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 16;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function drawVerticalMonumentPlaque(ctx: CanvasRenderingContext2D, size: number): void {
  const x0 = Math.round(size * 0.04);
  const y0 = Math.round(size * 0.02);
  const w = Math.round(size * 0.16);
  const h = Math.round(size * 0.96);

  // 温润汉白玉暖米底板，昼夜皆与深青铜题字形成清晰高反差
  const bg = ctx.createLinearGradient(x0, y0, x0 + w, y0 + h);
  bg.addColorStop(0, '#faf3e0');
  bg.addColorStop(0.5, '#f4e7c8');
  bg.addColorStop(1, '#ede0be');
  ctx.fillStyle = bg;
  ctx.fillRect(x0 - 8, y0 - 8, w + 16, h + 16);

  // 双层庄重青铜边线框
  ctx.strokeStyle = '#3b2c1e';
  ctx.lineWidth = 6;
  ctx.strokeRect(x0 + 6, y0 + 6, w - 12, h - 12);
  ctx.strokeStyle = '#9a7a48';
  ctx.lineWidth = 2.5;
  ctx.strokeRect(x0 + 14, y0 + 14, w - 28, h - 28);

  const chars = ['人', '民', '解', '放', '纪', '念', '碑'];
  const padTop = 44;
  const padBot = 44;
  const stepY = (h - padTop - padBot) / chars.length;
  const centerX = x0 + w * 0.5;

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font =
    '700 94px "KaiTi", "STKaiti", "FangSong", "SimSun", "Noto Serif SC", "Microsoft YaHei", "PingFang SC", "SimHei", serif';
  ctx.lineJoin = 'round';

  for (let i = 0; i < chars.length; i += 1) {
    const cy = y0 + padTop + stepY * (i + 0.5);
    // 细微浅金凹刻边晕与浓重深青铜主体，保证远观与近景均清晰可读
    ctx.strokeStyle = '#8b6a38';
    ctx.lineWidth = 4;
    ctx.strokeText(chars[i], centerX, cy);
    ctx.fillStyle = '#1b140e';
    ctx.fillText(chars[i], centerX, cy);
  }
  ctx.restore();
}

function drawClockDialAtlas(ctx: CanvasRenderingContext2D, size: number): void {
  const cx = size * 0.66;
  const cy = size * 0.66;
  const radius = size * 0.28;

  ctx.save();
  // 柔和象牙白径向渐变表盘，边缘微压暗营造玻璃表罩内嵌层次
  const dialGrad = ctx.createRadialGradient(cx, cy, radius * 0.08, cx, cy, radius);
  dialGrad.addColorStop(0, '#fffcf2');
  dialGrad.addColorStop(0.76, '#f8eed6');
  dialGrad.addColorStop(0.94, '#e5d4b0');
  dialGrad.addColorStop(1, '#c8b288');
  ctx.fillStyle = dialGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, radius + 12, 0, Math.PI * 2);
  ctx.fill();

  // 外铁路分钟轨道圈与内细装饰圈
  ctx.strokeStyle = '#3a2c1f';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.94, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = '#6f583c';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.85, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = '#9c825c';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.56, 0, Math.PI * 2);
  ctx.stroke();

  // 60 个分钟刻度与 12 个加粗整点主刻度（与 3D 立体青铜条刻度叠合增强近景精致度）
  for (let i = 0; i < 60; i += 1) {
    const ang = -Math.PI * 0.5 + (i / 60) * Math.PI * 2;
    const isHour = i % 5 === 0;
    const isCardinal = i % 15 === 0;
    const rOuter = radius * 0.93;
    const rInner = isCardinal ? radius * 0.72 : isHour ? radius * 0.78 : radius * 0.86;
    ctx.strokeStyle = isHour ? '#1e1610' : '#5a4734';
    ctx.lineWidth = isCardinal ? 11 : isHour ? 7 : 3;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(ang) * rInner, cy + Math.sin(ang) * rInner);
    ctx.lineTo(cx + Math.cos(ang) * rOuter, cy + Math.sin(ang) * rOuter);
    ctx.stroke();
  }

  // 十二时辰古典罗马数字刻度环
  const numerals = ['XII', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI'];
  ctx.fillStyle = '#241a12';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 32px Georgia, "Times New Roman", serif';
  for (let h = 0; h < 12; h += 1) {
    const ang = -Math.PI * 0.5 + (h / 12) * Math.PI * 2;
    const rNum = radius * 0.64;
    ctx.fillText(numerals[h], cx + Math.cos(ang) * rNum, cy + Math.sin(ang) * rNum);
  }

  // 表盘中心装饰环
  ctx.fillStyle = '#33261b';
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.08, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
