import * as THREE from 'three';
import {
  abs,
  attribute,
  cameraPosition,
  clamp,
  cos,
  float,
  fract,
  length,
  mix,
  normalMap,
  normalWorld,
  normalize,
  positionWorld,
  pow,
  sin,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { CurtainWallPbrPack } from '@/engine/world/skyline/RafflesLightShowMaterial';
import type { LightingPreset } from '@/game/types';

/** 重庆大剧院斜交菱形玻璃幕墙与江北嘴护岸花岗岩 PBR 贴图组（由 Google Flow 烘焙管线产出） */
export interface TheatreDiagridPbrPack {
  albedo: THREE.Texture;
  normal: THREE.Texture;
  roughness: THREE.Texture;
  shoreStoneAlbedo: THREE.Texture;
  shoreStoneNormal: THREE.Texture;
}

/** 高空地标航空红闪信标世界坐标（WFC 双尖塔、来福士双子塔、江北嘴 IFS/金融城与南岸双子塔） */
const AVIATION_BEACON_POSITIONS: ReadonlyArray<[number, number, number]> = [
  [-276.5, 412.5, 177.0],
  [-265.5, 412.5, 183.5],
  [638.0, 381.0, -589.0],
  [713.0, 381.0, -559.0],
  [-185.0, 372.5, -1195.0],
  [-30.0, 316.5, -1185.0],
  [68.0, 292.5, -1165.0],
  [-338.0, 290.5, -1135.0],
  [-390.0, 300.5, -1250.0],
  [360.0, 263.5, 1085.0],
  [455.0, 263.5, 1085.0],
  [1175.0, 287.5, -290.0],
];

/**
 * 统筹江北嘴重庆大剧院、江北嘴 CBD 十联屏摩天楼群、南岸喜来登双子塔/弹子石远景天际线
 * 及全城超高层航空障碍红闪信标的加载、WebGPU TSL 跨江同步动态灯光秀驱动与昼夜切换
 */
export class JiangbeizuiSkylineSystem {
  private readonly root = new THREE.Group();
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly uTime = uniform(0);
  private readonly uDusk = uniform(1);
  private readonly uWetness = uniform(0);
  private theatreGlassMat: MeshStandardNodeMaterial | null = null;
  private towersBodyMat: MeshStandardNodeMaterial | null = null;
  private mediaScreenMat: MeshStandardNodeMaterial | null = null;
  private deckCurbGlowMat: THREE.MeshStandardMaterial | null = null;
  private rafflesDeckMesh: THREE.Mesh | null = null;

  constructor() {
    this.root.name = 'Jiangbeizui_Distant_Skyline';
  }

  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    curtainPack: CurtainWallPbrPack,
    theatrePack: TheatreDiagridPbrPack,
    initialPreset: LightingPreset,
  ): Promise<void> {
    const gltf = await assetLoader.loadModelGlb('/models/jiangbeizui_skyline.glb');
    gltf.scene.updateMatrixWorld(true);

    const shoreGeo = this.extractDequantized(gltf.scene, 'JBZ_Shore_Base');
    const theatreGlassGeo = this.extractDequantized(gltf.scene, 'JBZ_Theatre_Glass');
    const theatreFrameGeo = this.extractDequantized(gltf.scene, 'JBZ_Theatre_Frame');
    const theatreGlowGeo = this.extractDequantized(gltf.scene, 'JBZ_Theatre_Glow');
    const towersBodyGeo = this.extractDequantized(gltf.scene, 'JBZ_Towers_Body');
    const mediaScreenGeo = this.extractDequantized(gltf.scene, 'JBZ_MediaScreen_Facade');
    const outlinesGeo = this.extractDequantized(gltf.scene, 'JBZ_Skyline_Outlines');

    const shoreMat = this.buildShoreMaterial(theatrePack);
    const theatreGlassMat = this.buildTheatreGlassMaterial(theatrePack);
    const theatreFrameMat = this.buildTheatreFrameMaterial();
    const theatreGlowMat = this.buildTheatreGlowMaterial();
    const towersBodyMat = this.buildTowersBodyMaterial(curtainPack);
    const mediaScreenMat = this.buildMediaScreenMaterial(curtainPack);
    const outlinesMat = this.buildOutlinesMaterial();

    this.theatreGlassMat = theatreGlassMat;
    this.towersBodyMat = towersBodyMat;
    this.mediaScreenMat = mediaScreenMat;

    const entries: Array<[string, THREE.BufferGeometry, THREE.Material]> = [
      ['JBZ_Shore_Base_Mesh', shoreGeo, shoreMat],
      ['JBZ_Theatre_Glass_Mesh', theatreGlassGeo, theatreGlassMat],
      ['JBZ_Theatre_Frame_Mesh', theatreFrameGeo, theatreFrameMat],
      ['JBZ_Theatre_Glow_Mesh', theatreGlowGeo, theatreGlowMat],
      ['JBZ_Towers_Body_Mesh', towersBodyGeo, towersBodyMat],
      ['JBZ_MediaScreen_Facade_Mesh', mediaScreenGeo, mediaScreenMat],
      ['JBZ_Skyline_Outlines_Mesh', outlinesGeo, outlinesMat],
    ];

    for (const [name, geo, mat] of entries) {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = name;
      mesh.frustumCulled = false;
      mesh.castShadow =
        name === 'JBZ_Towers_Body_Mesh' ||
        name === 'JBZ_MediaScreen_Facade_Mesh' ||
        name === 'JBZ_Theatre_Glass_Mesh' ||
        name === 'JBZ_Theatre_Frame_Mesh';
      mesh.receiveShadow =
        name === 'JBZ_Shore_Base_Mesh' ||
        name === 'JBZ_Theatre_Glass_Mesh' ||
        name === 'JBZ_Theatre_Frame_Mesh';
      this.root.add(mesh);
    }

    this.buildAviationBeacons();
    this.buildRafflesDeckPlatformAndRailing(shoreMat);
    this.applyLightingPreset(initialPreset);
    scene.add(this.root);
  }

  /** 返回抬升后的江北嘴来福士观景花岗岩露台实体网格，供视觉地面射线与物理碰撞体统一注册 */
  public getRafflesDeckMesh(): THREE.Mesh | null {
    return this.rafflesDeckMesh;
  }

  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    this.uDusk.value = isDusk ? 1 : 0;
    if (this.theatreGlassMat) {
      this.theatreGlassMat.envMapIntensity = isDusk ? 0.65 : 1.75;
    }
    if (this.towersBodyMat) {
      this.towersBodyMat.envMapIntensity = isDusk ? 0.72 : 1.48;
    }
    if (this.mediaScreenMat) {
      this.mediaScreenMat.envMapIntensity = isDusk ? 0.42 : 1.55;
    }
    if (this.deckCurbGlowMat) {
      this.deckCurbGlowMat.emissiveIntensity = isDusk ? 0.62 : 0.04;
      this.deckCurbGlowMat.color.set(isDusk ? '#5e3914' : '#7b828c');
    }
  }

  public setWeatherState(wetness: number): void {
    this.uWetness.value = THREE.MathUtils.clamp(wetness, 0, 1);
  }

  public update(elapsedSeconds: number): void {
    this.uTime.value = elapsedSeconds;
  }

  public dispose(): void {
    this.root.removeFromParent();
    for (const geo of this.geometries) {
      geo.dispose();
    }
    this.geometries.length = 0;
    for (const mat of this.materials) {
      mat.dispose();
    }
    this.materials.length = 0;
    this.theatreGlassMat = null;
    this.towersBodyMat = null;
    this.mediaScreenMat = null;
    this.deckCurbGlowMat = null;
    this.rafflesDeckMesh = null;
  }

  /**
   * 构筑抬升至 y=11.50m 的八角花岗岩亲水观景露台实体（彻底越过西北角 10.61m 岸坡草地并封装原低位栏杆），
   * 并沿全周 360° 无缝布设双杠金属护栏与 4 组实木花岗岩观景长椅
   */
  private buildRafflesDeckPlatformAndRailing(shoreMat: MeshStandardNodeMaterial): void {
    const deckCx = 62.0;
    const deckCz = -856.0;
    const deckYaw = (24 * Math.PI) / 180;
    const deckTopY = 11.5;
    const deckBotY = 4.0;
    const cs = Math.cos(deckYaw);
    const sn = Math.sin(deckYaw);
    const toWorld = (lx: number, y: number, lz: number): THREE.Vector3 =>
      new THREE.Vector3(deckCx + lx * cs - lz * sn, y, deckCz + lx * sn + lz * cs);

    // 顺时针（+Y 俯视逆时针）八角切角外轮廓，与原 GLB 48m×18m (chamfer=3.5m) 露台平面完全同位对齐
    const polyLocal: ReadonlyArray<[number, number]> = [
      [20.5, 9.0],
      [24.0, 5.5],
      [24.0, -5.5],
      [20.5, -9.0],
      [-20.5, -9.0],
      [-24.0, -5.5],
      [-24.0, 5.5],
      [-20.5, 9.0],
    ];
    const polyWorld = polyLocal.map(([lx, lz]) => toWorld(lx, deckTopY, lz));
    const centerW = toWorld(0, deckTopY, 0);

    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const pushVert = (
      x: number,
      y: number,
      z: number,
      nx: number,
      ny: number,
      nz: number,
      u: number,
      v: number,
      r: number,
      g: number,
      b: number,
    ): void => {
      positions.push(x, y, z);
      normals.push(nx, ny, nz);
      uvs.push(u, v);
      colors.push(r, g, b);
    };

    const [topR, topG, topB] = [0.46, 0.49, 0.54];
    const [wallR, wallG, wallB] = [0.36, 0.39, 0.44];
    for (let i = 0; i < polyWorld.length; i += 1) {
      const a = polyWorld[i];
      const b = polyWorld[(i + 1) % polyWorld.length];
      pushVert(centerW.x, deckTopY, centerW.z, 0, 1, 0, centerW.x / 32, centerW.z / 24, topR, topG, topB);
      pushVert(a.x, deckTopY, a.z, 0, 1, 0, a.x / 32, a.z / 24, topR, topG, topB);
      pushVert(b.x, deckTopY, b.z, 0, 1, 0, b.x / 32, b.z / 24, topR, topG, topB);

      const ex = b.x - a.x;
      const ez = b.z - a.z;
      const eLen = Math.hypot(ex, ez) || 1;
      const nx = -ez / eLen;
      const nz = ex / eLen;
      const u0 = 0;
      const u1 = eLen / 32;
      const vTop = deckTopY / 24;
      const vBot = deckBotY / 24;

      pushVert(a.x, deckTopY, a.z, nx, 0, nz, u0, vTop, wallR, wallG, wallB);
      pushVert(a.x, deckBotY, a.z, nx, 0, nz, u0, vBot, wallR, wallG, wallB);
      pushVert(b.x, deckBotY, b.z, nx, 0, nz, u1, vBot, wallR, wallG, wallB);

      pushVert(a.x, deckTopY, a.z, nx, 0, nz, u0, vTop, wallR, wallG, wallB);
      pushVert(b.x, deckBotY, b.z, nx, 0, nz, u1, vBot, wallR, wallG, wallB);
      pushVert(b.x, deckTopY, b.z, nx, 0, nz, u1, vTop, wallR, wallG, wallB);
    }

    const deckGeo = new THREE.BufferGeometry();
    deckGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    deckGeo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    deckGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    deckGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    deckGeo.computeBoundingBox();
    deckGeo.computeBoundingSphere();
    this.geometries.push(deckGeo);

    const deckMesh = new THREE.Mesh(deckGeo, shoreMat);
    deckMesh.name = 'JBZ_RafflesDeck_Slab';
    deckMesh.frustumCulled = false;
    deckMesh.castShadow = true;
    deckMesh.receiveShadow = true;
    this.rafflesDeckMesh = deckMesh;
    this.root.add(deckMesh);

    // 沿八角露台全周 360° 完整闭环护栏（南/东/北/西全边同色同高统一构建）
    const cornerChains: Array<Array<[number, number]>> = [
      [
        [21.5, 8.4],
        [23.4, 6.2],
        [23.4, -5.8],
        [20.2, -8.5],
        [-20.2, -8.5],
        [-23.4, -5.8],
        [-23.4, 6.2],
        [-21.5, 8.4],
        [21.5, 8.4],
      ],
    ];

    const railMat = new THREE.MeshStandardMaterial({
      color: '#323f50',
      roughness: 0.48,
      metalness: 0.52,
    });
    const curbGlowMat = new THREE.MeshStandardMaterial({
      color: '#5e3914',
      emissive: '#d97706',
      emissiveIntensity: 0.62,
      roughness: 0.68,
      metalness: 0.08,
    });
    this.deckCurbGlowMat = curbGlowMat;
    this.materials.push(railMat, curbGlowMat);

    const railGroup = new THREE.Group();
    railGroup.name = 'JBZ_RafflesDeck_SideRailings';
    const postGeo = new THREE.BoxGeometry(0.20, 0.97, 0.20);
    this.geometries.push(postGeo);

    for (const corners of cornerChains) {
      for (let i = 0; i < corners.length - 1; i += 1) {
        const [x0, z0] = corners[i];
        const [x1, z1] = corners[i + 1];
        const segLen = Math.hypot(x1 - x0, z1 - z0);
        const p0 = toWorld(x0, 0, z0);
        const p1 = toWorld(x1, 0, z1);
        const midX = (p0.x + p1.x) * 0.5;
        const midZ = (p0.z + p1.z) * 0.5;
        const yaw = Math.atan2(p1.x - p0.x, p1.z - p0.z);

        const topGeo = new THREE.BoxGeometry(0.16, 0.16, segLen + 0.12);
        const midGeo = new THREE.BoxGeometry(0.1, 0.08, segLen + 0.1);
        const curbGeo = new THREE.BoxGeometry(0.30, 0.30, segLen + 0.14);
        this.geometries.push(topGeo, midGeo, curbGeo);

        const topMesh = new THREE.Mesh(topGeo, railMat);
        topMesh.position.set(midX, deckTopY + 0.9, midZ);
        topMesh.rotation.y = yaw;
        topMesh.castShadow = true;
        topMesh.receiveShadow = true;
        const midMesh = new THREE.Mesh(midGeo, railMat);
        midMesh.position.set(midX, deckTopY + 0.57, midZ);
        midMesh.rotation.y = yaw;
        midMesh.castShadow = true;
        midMesh.receiveShadow = true;
        const curbMesh = new THREE.Mesh(curbGeo, curbGlowMat);
        curbMesh.position.set(midX, deckTopY + 0.22, midZ);
        curbMesh.rotation.y = yaw;
        curbMesh.castShadow = true;
        curbMesh.receiveShadow = true;
        railGroup.add(topMesh, midMesh, curbMesh);

        const steps = Math.max(1, Math.round(segLen / 4.2));
        for (let k = 0; k <= steps; k += 1) {
          if (k === 0) {
            continue;
          }
          const t = k / steps;
          const postPos = toWorld(x0 + (x1 - x0) * t, deckTopY + 0.485, z0 + (z1 - z0) * t);
          const post = new THREE.Mesh(postGeo, railMat);
          post.position.copy(postPos);
          post.rotation.y = yaw;
          post.castShadow = true;
          post.receiveShadow = true;
          railGroup.add(post);
        }
      }
    }

    // 沿观景露台中轴对称布置 4 组实木花岗岩滨江观景长椅，全部贴合 y=11.50m 花岗岩铺装并投射清晰日光阴影
    const benchWoodMat = new THREE.MeshStandardMaterial({
      color: '#6e4c32',
      roughness: 0.72,
      metalness: 0.06,
    });
    const benchBaseMat = new THREE.MeshStandardMaterial({
      color: '#5a626e',
      roughness: 0.84,
      metalness: 0.08,
    });
    this.materials.push(benchWoodMat, benchBaseMat);
    const seatGeo = new THREE.BoxGeometry(2.6, 0.1, 0.58);
    const legGeo = new THREE.BoxGeometry(0.24, 0.42, 0.52);
    this.geometries.push(seatGeo, legGeo);

    for (const bx of [-11.5, -3.5, 5.5, 13.5]) {
      const bGroup = new THREE.Group();
      const pos = toWorld(bx, deckTopY, -1.6);
      bGroup.position.copy(pos);
      bGroup.rotation.y = -deckYaw;
      const seat = new THREE.Mesh(seatGeo, benchWoodMat);
      seat.position.set(0, 0.47, 0);
      seat.castShadow = true;
      seat.receiveShadow = true;
      const legL = new THREE.Mesh(legGeo, benchBaseMat);
      legL.position.set(-0.98, 0.21, 0);
      legL.castShadow = true;
      legL.receiveShadow = true;
      const legR = new THREE.Mesh(legGeo, benchBaseMat);
      legR.position.set(0.98, 0.21, 0);
      legR.castShadow = true;
      legR.receiveShadow = true;
      bGroup.add(seat, legL, legR);
      railGroup.add(bGroup);
    }

    this.root.add(railGroup);
  }

  private buildShoreMaterial(pack: TheatreDiagridPbrPack): MeshStandardNodeMaterial {
    const stoneUv = uv().mul(2.4);
    const stoneAlbedo = texture(pack.shoreStoneAlbedo, stoneUv).rgb;
    const stoneNorm = texture(pack.shoreStoneNormal, stoneUv);
    const vCol = attribute('color', 'vec3');
    // 江北嘴护岸与亲水观景台叠加真实花岗岩块石纹理与低矮暖金泛光，日间适度提亮花岗岩基调以凸显阳光与护栏阴影层次
    const promenadeBand = smoothstep(4.0, 12.0, positionWorld.y).mul(
      float(1.0).sub(smoothstep(18.0, 26.0, positionWorld.y)),
    );
    const dayStoneLift = mix(float(1.38), float(1.0), this.uDusk);
    const mat = new MeshStandardNodeMaterial({
      color: '#ffffff',
      roughness: 0.86,
      metalness: 0.05,
      envMapIntensity: 0.58,
    });
    mat.name = 'Mat_JBZ_Shore_TSL';
    mat.colorNode = vCol.mul(stoneAlbedo.mul(0.78).add(0.46)).mul(dayStoneLift);
    mat.normalNode = normalMap(stoneNorm, vec2(0.78, 0.78));
    mat.emissiveNode = vec3(0.42, 0.28, 0.14).mul(promenadeBand).mul(0.18).mul(this.uDusk);
    this.materials.push(mat);
    return mat;
  }

  /** 重庆大剧院「孤帆远影」双层折面玻璃棱壳 TSL 材质：深宝石翡翠绿/电光青/鎏金高饱和内透流光 */
  private buildTheatreGlassMaterial(pack: TheatreDiagridPbrPack): MeshStandardNodeMaterial {
    const uTime = this.uTime;
    const uDusk = this.uDusk;

    const glassUv = uv().mul(1.35);
    const diagridAlbedo = texture(pack.albedo, glassUv).rgb;
    const diagridNorm = texture(pack.normal, glassUv);
    const diagridRough = texture(pack.roughness, glassUv).r;

    const shipU = clamp(positionWorld.x.add(115.0).div(210.0), 0.0, 1.0);
    const heightV = clamp(positionWorld.y.sub(16.0).div(55.0), 0.0, 1.0);

    // 与来福士 36 秒四幕灯光秀同频同步，但以标志性的宝石青翠/鎏金为主视觉
    const phase = fract(uTime.div(36.0)).mul(4.0);
    const w0 = smoothstep(0.0, 0.14, phase).mul(float(1.0).sub(smoothstep(0.86, 1.0, phase)));
    const w1 = smoothstep(1.0, 1.14, phase).mul(float(1.0).sub(smoothstep(1.86, 2.0, phase)));
    const w2 = smoothstep(2.0, 2.14, phase).mul(float(1.0).sub(smoothstep(2.86, 3.0, phase)));
    const w3 = smoothstep(3.0, 3.14, phase).mul(float(1.0).sub(smoothstep(3.86, 4.0, phase)));
    const wrapEdge = float(1.0).sub(smoothstep(0.0, 0.14, phase)).add(smoothstep(3.86, 4.0, phase));
    const m0 = clamp(w0.add(wrapEdge), 0.0, 1.0);

    const sweep = sin(shipU.mul(5.2).sub(uTime.mul(1.1)).add(heightV.mul(2.8))).mul(0.5).add(0.5);
    const palEmerald = mix(vec3(0.02, 0.56, 0.78), vec3(0.06, 0.96, 0.66), sweep);
    const palGold = mix(vec3(0.92, 0.42, 0.06), vec3(1.0, 0.84, 0.24), sweep);
    const palCyan = mix(vec3(0.02, 0.36, 0.96), vec3(0.18, 0.92, 1.0), sweep);
    const palCyber = mix(vec3(0.54, 0.14, 0.96), vec3(0.98, 0.22, 0.62), sweep);

    const mSum = m0.add(w1).add(w2).add(w3).add(0.0001);
    const theatreCol = palEmerald
      .mul(m0)
      .add(palGold.mul(w1))
      .add(palCyan.mul(w2))
      .add(palCyber.mul(w3))
      .div(mSum);

    // 菱形暗色钢框遮罩内透玻璃光，突显 GMP 折面玻璃网格建筑锐利度
    const glassPanelMask = smoothstep(0.20, 0.62, diagridAlbedo.g);
    const viewDir = normalize(cameraPosition.sub(positionWorld));
    const fresnel = pow(clamp(float(1.0).sub(abs(normalWorld.dot(viewDir))), 0.0, 1.0), 2.3);

    const mat = new MeshStandardNodeMaterial({
      color: '#ffffff',
      roughness: 0.16,
      metalness: 0.46,
      envMapIntensity: 0.65,
    });
    mat.name = 'Mat_JBZ_TheatreGlass_TSL';
    mat.colorNode = mix(
      mix(vec3(0.36, 0.70, 0.76), diagridAlbedo.mul(vec3(0.80, 0.98, 1.0)), 0.74),
      vec3(0.02, 0.07, 0.11).add(diagridAlbedo.mul(vec3(0.06, 0.14, 0.18))),
      uDusk,
    );
    mat.normalNode = normalMap(diagridNorm, vec2(0.82, 0.82));
    mat.roughnessNode = clamp(
      mix(diagridRough.mul(0.52).add(0.08), float(0.12), this.uWetness.mul(0.5)),
      0.08,
      0.50,
    );
    mat.emissiveNode = theatreCol
      .mul(glassPanelMask.mul(0.86).add(0.14))
      .mul(float(0.92).add(fresnel.mul(0.52)))
      .mul(uDusk);

    this.materials.push(mat);
    return mat;
  }

  private buildTheatreFrameMaterial(): MeshStandardNodeMaterial {
    const mat = new MeshStandardNodeMaterial({
      vertexColors: true,
      roughness: 0.42,
      metalness: 0.72,
      envMapIntensity: 0.92,
    });
    mat.name = 'Mat_JBZ_TheatreFrame_TSL';
    this.materials.push(mat);
    return mat;
  }

  private buildTheatreGlowMaterial(): MeshStandardNodeMaterial {
    const pulse = sin(this.uTime.mul(1.4).add(positionWorld.x.mul(0.02))).mul(0.14).add(1.0);
    const isRidge = smoothstep(30.0, 42.0, positionWorld.y);
    const col = mix(vec3(1.0, 0.70, 0.26), vec3(0.36, 0.92, 1.0), isRidge.mul(0.58));

    const mat = new MeshStandardNodeMaterial({
      vertexColors: true,
      roughness: 0.25,
      metalness: 0.14,
    });
    mat.name = 'Mat_JBZ_TheatreGlow_TSL';
    mat.emissiveNode = col.mul(pulse).mul(1.22).mul(mix(float(0.04), float(1.0), this.uDusk));
    this.materials.push(mat);
    return mat;
  }

  /** 江北嘴 CBD 18 座摩天楼与南岸群楼主体：复用渝中同源精致 glassTower 窗格贴图 + Google Flow 幕墙法线 */
  private buildTowersBodyMaterial(pack: CurtainWallPbrPack): MeshStandardNodeMaterial {
    const uDusk = this.uDusk;
    const isVertical = float(1.0).sub(smoothstep(0.55, 0.78, abs(normalWorld.y)));

    const winUv = uv();
    const detailUv = uv().mul(2.4);
    const winMap = texture(pack.facadeWindows.map, winUv).rgb;
    const winEmit = texture(pack.facadeWindows.emissiveMap, winUv).rgb;
    const wallNorm = texture(pack.normal, detailUv);
    const wallRough = texture(pack.roughness, detailUv).r;

    const towerViewDist = length(cameraPosition.sub(positionWorld));
    const normAa = float(1.0).sub(smoothstep(120.0, 400.0, towerViewDist));
    const mat = new MeshStandardNodeMaterial({
      color: '#ffffff',
      roughness: 0.36,
      metalness: 0.44,
      envMapIntensity: 0.72,
    });
    mat.name = 'Mat_JBZ_TowersBody_TSL';
    mat.colorNode = mix(
      winMap.mul(vec3(0.84, 0.92, 1.0)),
      winMap.mul(vec3(0.28, 0.38, 0.52)),
      uDusk,
    );
    mat.normalNode = normalMap(wallNorm, vec2(normAa.mul(0.24)));
    mat.roughnessNode = clamp(wallRough.mul(0.38).add(0.28), 0.24, 0.68);
    mat.emissiveNode = winEmit.mul(isVertical).mul(1.18).mul(uDusk);

    this.materials.push(mat);
    return mat;
  }

  /** 江北嘴滨江「十联屏」与南岸喜来登双子塔跨楼同步巨幕 LED 灯光秀：深夜暗幕 + 高反差霓虹巨浪 */
  private buildMediaScreenMaterial(pack: CurtainWallPbrPack): MeshStandardNodeMaterial {
    const uTime = this.uTime;
    const uDusk = this.uDusk;

    const detailUv = uv().mul(2.2);
    const winAlbedo = texture(pack.facadeWindows.map, uv()).rgb;
    const wallNorm = texture(pack.normal, detailUv);

    // 跨江北嘴 1.1km 滨江天际线归一化横纵坐标
    const acrossU = clamp(positionWorld.x.add(620.0).div(940.0), 0.0, 1.0);
    const heightV = clamp(positionWorld.y.sub(42.0).div(285.0), 0.0, 1.0);

    // 真实建筑级楼层结构暗缝 + 竖向 LED 灯栅，按视距平滑抗锯齿淡化至均值，彻底消除 600–1100m 跨江水平扫描线摩尔纹闪影
    const mediaViewDist = length(cameraPosition.sub(positionWorld));
    const floorAa = float(1.0).sub(smoothstep(220.0, 680.0, mediaViewDist));
    const colAa = float(1.0).sub(smoothstep(150.0, 440.0, mediaViewDist));
    const rawFloorBand = float(1.0).sub(
      smoothstep(0.16, 0.34, abs(fract(positionWorld.y.mul(0.28)).sub(0.5))),
    );
    const rawColFin = float(1.0).sub(
      smoothstep(0.12, 0.32, abs(fract(positionWorld.x.mul(0.72)).sub(0.5))),
    );
    const floorBand = mix(float(0.64), rawFloorBand, floorAa);
    const colFin = mix(float(0.68), rawColFin, colAa);
    const ledGrid = floorBand.mul(colFin.mul(0.74).add(0.26));

    // 与来福士 36s 主演出同频轮播（微偏移 4.5s 形成“两岸对话”波浪呼应，宽过渡避免色块突切）
    const phase = fract(uTime.add(4.5).div(36.0)).mul(4.0);
    const w0 = smoothstep(0.0, 0.34, phase).mul(float(1.0).sub(smoothstep(0.66, 1.0, phase)));
    const w1 = smoothstep(1.0, 1.34, phase).mul(float(1.0).sub(smoothstep(1.66, 2.0, phase)));
    const w2 = smoothstep(2.0, 2.34, phase).mul(float(1.0).sub(smoothstep(2.66, 3.0, phase)));
    const w3 = smoothstep(3.0, 3.34, phase).mul(float(1.0).sub(smoothstep(3.66, 4.0, phase)));
    const wrapEdge = float(1.0).sub(smoothstep(0.0, 0.34, phase)).add(smoothstep(3.66, 4.0, phase));
    const m0 = clamp(w0.add(wrapEdge), 0.0, 1.0);

    // 跨十栋摩天楼连贯起伏的山城波浪曲线与水平激光脉冲（保留深暗玻璃底色拉开高对比层次）
    const waveLine1 = sin(acrossU.mul(8.5).sub(uTime.mul(1.25))).mul(0.24)
      .add(cos(acrossU.mul(4.2).add(uTime.mul(0.55))).mul(0.12))
      .add(0.46);
    const band1 = pow(clamp(float(1.0).sub(abs(heightV.sub(waveLine1)).mul(4.4)), 0.0, 1.0), 2.1);

    const waveLine2 = sin(acrossU.mul(11.0).add(uTime.mul(1.05))).mul(0.20).add(0.58);
    const band2 = pow(clamp(float(1.0).sub(abs(heightV.sub(waveLine2)).mul(5.2)), 0.0, 1.0), 2.4);

    const horizSweep = pow(
      clamp(float(1.0).sub(abs(acrossU.sub(fract(uTime.mul(0.13)))).mul(11.0)), 0.0, 1.0),
      2.6,
    );
    const vertPulse = pow(
      clamp(float(1.0).sub(abs(heightV.sub(fract(uTime.mul(0.17)))).mul(10.0)), 0.0, 1.0),
      2.6,
    );

    const cCyber = vec3(0.012, 0.036, 0.12)
      .add(vec3(0.0, 0.78, 1.0).mul(band1).mul(1.12))
      .add(vec3(0.92, 0.12, 0.66).mul(band2).mul(1.06))
      .add(vec3(0.32, 0.88, 1.0).mul(horizSweep).mul(0.68));

    const cGold = vec3(0.06, 0.025, 0.01)
      .add(vec3(1.0, 0.52, 0.06).mul(band1).mul(1.12))
      .add(vec3(1.0, 0.82, 0.24).mul(band2).mul(1.04))
      .add(vec3(1.0, 0.90, 0.54).mul(vertPulse).mul(0.72));

    const cEmerald = vec3(0.008, 0.048, 0.085)
      .add(vec3(0.02, 0.92, 0.64).mul(band1).mul(1.12))
      .add(vec3(0.04, 0.62, 1.0).mul(band2).mul(1.02))
      .add(vec3(0.42, 0.96, 1.0).mul(horizSweep).mul(0.70));

    const cCrimson = vec3(0.075, 0.014, 0.02)
      .add(vec3(0.94, 0.10, 0.20).mul(band1).mul(1.14))
      .add(vec3(1.0, 0.70, 0.16).mul(band2).mul(1.05))
      .add(vec3(1.0, 0.84, 0.42).mul(vertPulse).mul(0.68));

    const mSum = m0.add(w1).add(w2).add(w3).add(0.0001);
    const rawMedia = cCyber
      .mul(m0)
      .add(cGold.mul(w1))
      .add(cEmerald.mul(w2))
      .add(cCrimson.mul(w3))
      .div(mSum);
    // 软色调压缩防止多波峰叠加过曝泛白，始终维持高饱和赛博霓虹锐利度
    const mediaCol = rawMedia.div(rawMedia.add(vec3(0.65, 0.65, 0.65))).mul(1.42);

    const mat = new MeshStandardNodeMaterial({
      color: '#ffffff',
      roughness: 0.16,
      metalness: 0.68,
      envMapIntensity: 0.42,
    });
    mat.name = 'Mat_JBZ_MediaScreen_TSL';
    mat.colorNode = mix(
      winAlbedo.mul(vec3(0.55, 0.68, 0.84)),
      winAlbedo.mul(vec3(0.05, 0.09, 0.15)),
      uDusk,
    );
    mat.normalNode = normalMap(wallNorm, vec2(0.48, 0.48));
    mat.emissiveNode = mediaCol.mul(ledGrid.mul(0.90).add(0.10)).mul(uDusk);

    this.materials.push(mat);
    return mat;
  }

  private buildOutlinesMaterial(): MeshStandardNodeMaterial {
    const breath = sin(this.uTime.mul(1.5).add(positionWorld.x.mul(0.008)).add(positionWorld.y.mul(0.015)))
      .mul(0.14)
      .add(0.96);
    const vCol = attribute('color', 'vec3');
    const isHighLine = smoothstep(50.0, 120.0, positionWorld.y);
    const isDeckCurb = float(1.0).sub(smoothstep(10.5, 14.5, positionWorld.y));
    const towerTint = mix(vCol, mix(vec3(1.0, 0.72, 0.28), vec3(0.28, 0.86, 1.0), isHighLine.mul(0.48)), 0.45);
    // 远距薄轮廓灯槽随距离柔和降噪，避免 800m 摩天楼转角细边碎裂成闪烁白点虚线
    const outlineDist = length(cameraPosition.sub(positionWorld));
    const farOutlineDamp = mix(float(0.32), float(1.0), float(1.0).sub(smoothstep(520.0, 1180.0, outlineDist)));
    const duskBase = mix(towerTint, vec3(0.11, 0.042, 0.008), isDeckCurb);
    const duskEmitCol = mix(
      towerTint.mul(breath).mul(0.62).mul(farOutlineDamp),
      vec3(0.42, 0.145, 0.006),
      isDeckCurb,
    );

    const mat = new MeshStandardNodeMaterial({
      color: '#ffffff',
      roughness: 0.62,
      metalness: 0.12,
    });
    mat.name = 'Mat_JBZ_Outlines_TSL';
    // 日间贴近深蓝灰建筑窗框底色消除高对比细白描边断裂感，入夜激活克制轮廓光
    mat.colorNode = mix(vec3(0.20, 0.25, 0.33), duskBase, this.uDusk);
    mat.emissiveNode = duskEmitCol.mul(mix(float(0.01), float(1.0), this.uDusk));
    this.materials.push(mat);
    return mat;
  }

  private buildAviationBeacons(): void {
    const sphereGeo = new THREE.SphereGeometry(2.2, 10, 8);
    this.geometries.push(sphereGeo);

    const flash = smoothstep(0.32, 0.92, sin(this.uTime.mul(2.4).add(positionWorld.x.mul(0.01))).mul(0.5).add(0.5));
    const mat = new MeshStandardNodeMaterial({
      color: '#ff2b2b',
      roughness: 0.2,
      metalness: 0.1,
    });
    mat.name = 'Mat_Skyline_AviationBeacon_TSL';
    mat.emissiveNode = vec3(1.0, 0.14, 0.10)
      .mul(float(0.35).add(flash.mul(2.15)))
      .mul(mix(float(0.22), float(1.0), this.uDusk));
    this.materials.push(mat);

    const inst = new THREE.InstancedMesh(sphereGeo, mat, AVIATION_BEACON_POSITIONS.length);
    inst.name = 'Skyline_Aviation_Beacons';
    inst.frustumCulled = false;
    const dummy = new THREE.Matrix4();
    for (let i = 0; i < AVIATION_BEACON_POSITIONS.length; i += 1) {
      const [x, y, z] = AVIATION_BEACON_POSITIONS[i];
      dummy.makeTranslation(x, y, z);
      inst.setMatrixAt(i, dummy);
    }
    inst.instanceMatrix.needsUpdate = true;
    this.root.add(inst);
  }

  private extractDequantized(root: THREE.Object3D, name: string): THREE.BufferGeometry {
    const target = root.getObjectByName(name);
    if (!(target instanceof THREE.Mesh)) {
      throw new Error(`jiangbeizui_skyline.glb 缺少必需网格节点: ${name}`);
    }
    target.updateMatrixWorld(true);
    const src = target.geometry;
    const posAttr = src.getAttribute('position');
    if (!posAttr) {
      throw new Error(`网格缺少顶点位置属性: ${name}`);
    }

    const v = new THREE.Vector3();
    const uvVec = new THREE.Vector2();
    const nMat = new THREE.Matrix3();

    const positions = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i += 1) {
      v.fromBufferAttribute(posAttr, i).applyMatrix4(target.matrixWorld);
      positions[i * 3] = v.x;
      positions[i * 3 + 1] = v.y;
      positions[i * 3 + 2] = v.z;
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const normAttr = src.getAttribute('normal');
    if (normAttr) {
      nMat.getNormalMatrix(target.matrixWorld);
      const normals = new Float32Array(normAttr.count * 3);
      for (let i = 0; i < normAttr.count; i += 1) {
        v.fromBufferAttribute(normAttr, i).applyMatrix3(nMat).normalize();
        normals[i * 3] = v.x;
        normals[i * 3 + 1] = v.y;
        normals[i * 3 + 2] = v.z;
      }
      out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    } else {
      out.computeVertexNormals();
    }

    const uvAttr = src.getAttribute('uv');
    if (uvAttr) {
      const uvs = new Float32Array(uvAttr.count * 2);
      for (let i = 0; i < uvAttr.count; i += 1) {
        uvVec.fromBufferAttribute(uvAttr, i);
        uvs[i * 2] = uvVec.x;
        uvs[i * 2 + 1] = uvVec.y;
      }
      out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    }

    const colorAttr = src.getAttribute('color');
    if (colorAttr) {
      const colors = new Float32Array(colorAttr.count * 3);
      for (let i = 0; i < colorAttr.count; i += 1) {
        colors[i * 3] = colorAttr.getX(i);
        colors[i * 3 + 1] = colorAttr.getY(i);
        colors[i * 3 + 2] = colorAttr.getZ(i);
      }
      out.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }

    if (src.index) {
      out.setIndex(src.index.clone());
    }
    out.computeBoundingBox();
    out.computeBoundingSphere();
    this.geometries.push(out);
    return out;
  }
}
