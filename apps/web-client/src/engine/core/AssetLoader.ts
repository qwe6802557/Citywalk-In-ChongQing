import { MeshoptDecoder } from 'meshoptimizer';
import * as THREE from 'three';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import {
  acceleratedRaycast,
  computeBoundsTree,
  disposeBoundsTree,
} from 'three-mesh-bvh';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

/** Blender 区块 GLB 解析后的视觉网格与独立低面碰撞网格拆分结果 */
export interface ParsedChunkAsset {
  visualRoot: THREE.Group;
  colliderMeshes: THREE.Mesh[];
  cameraOccluders: THREE.Mesh[];
}

/**
 * 统一管理重庆城市区块 GLB 流式加载、Meshopt/KTX2 硬件解码及 BVH 空间加速树构建
 */
export class AssetLoader {
  private readonly gltfLoader: GLTFLoader;
  private readonly dracoLoader: DRACOLoader;
  private readonly ktx2Loader: KTX2Loader;

  constructor(renderer: unknown) {
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath('/decoders/draco/');

    this.ktx2Loader = new KTX2Loader();
    this.ktx2Loader.setTranscoderPath('/decoders/basis/');
    if (renderer && typeof (renderer as THREE.WebGLRenderer).capabilities !== 'undefined') {
      this.ktx2Loader.detectSupport(renderer as THREE.WebGLRenderer);
    }

    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setMeshoptDecoder(MeshoptDecoder);
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
    this.gltfLoader.setKTX2Loader(this.ktx2Loader);
  }

  /** 加载单个区块 GLB 并按 Col_* / Vis_* 命名规约自动分流碰撞体与渲染体 */
  public async loadChunkGlb(url: string): Promise<ParsedChunkAsset> {
    await MeshoptDecoder.ready;
    const gltf = await this.gltfLoader.loadAsync(url);

    const visualRoot = new THREE.Group();
    const colliderMeshes: THREE.Mesh[] = [];
    const cameraOccluders: THREE.Mesh[] = [];

    gltf.scene.updateMatrixWorld(true);
    gltf.scene.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      if (node.name.startsWith('Col_')) {
        node.visible = false;
        colliderMeshes.push(node);
        return;
      }

      const mats = Array.isArray(node.material) ? node.material : [node.material];
      let hasTranslucentGlass = false;
      for (const mat of mats) {
        if (mat && (mat.transparent || mat.opacity < 0.99)) {
          hasTranslucentGlass = true;
          mat.transparent = true;
          mat.depthWrite = false;
          mat.side = THREE.DoubleSide;
        }
      }

      node.castShadow = !hasTranslucentGlass;
      node.receiveShadow = true;
      node.geometry.computeBoundsTree();
      if (!hasTranslucentGlass) {
        cameraOccluders.push(node);
      }
    });

    visualRoot.add(gltf.scene);

    return {
      visualRoot,
      colliderMeshes,
      cameraOccluders,
    };
  }

  /** 加载骨骼角色或组件化载具 GLB 原始资产（保留蒙皮骨骼层级与多轨道 AnimationClip） */
  public async loadModelGlb(url: string): Promise<GLTF> {
    await MeshoptDecoder.ready;
    return this.gltfLoader.loadAsync(url);
  }

  public dispose(): void {
    this.dracoLoader.dispose();
    this.ktx2Loader.dispose();
  }
}
