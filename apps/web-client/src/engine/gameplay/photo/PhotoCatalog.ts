/** 自由拍照模式内置的 5 款重庆电影级 GPU TSL 实时滤镜标识 */
export type PhotoFilterId = 'natural' | 'cyber' | 'film' | 'noir' | 'golden';

export interface PhotoFilterSpec {
  id: PhotoFilterId;
  label: string;
  shortTag: string;
}

/** 重庆「山城七大名片」打卡图鉴地标真源契约 */
export interface PhotoAlbumLandmark {
  id: string;
  name: string;
  subtitle: string;
  worldX: number;
  worldY: number;
  worldZ: number;
  /** 允许有效取景入画的最大视距（米） */
  maxCaptureRadius: number;
}

export const PHOTO_FILTERS: readonly PhotoFilterSpec[] = [
  { id: 'natural', label: '原色写实', shortTag: '原色' },
  { id: 'cyber', label: '赛博山城', shortTag: '赛博' },
  { id: 'film', label: '重庆胶片', shortTag: '胶片' },
  { id: 'noir', label: '雾都黑白', shortTag: '黑白' },
  { id: 'golden', label: '鎏金夜画', shortTag: '鎏金' },
];

export const PHOTO_ALBUM_LANDMARKS: readonly PhotoAlbumLandmark[] = [
  {
    id: 'hongyadong',
    name: '洪崖洞吊脚楼',
    subtitle: '千与千寻般的 11 层悬崖巴渝吊脚楼群',
    worldX: -172,
    worldY: 36,
    worldZ: -168,
    maxCaptureRadius: 340,
  },
  {
    id: 'jiefangbei',
    name: '解放碑纪念碑',
    subtitle: '渝中步行街中心八角人民解放纪念碑',
    worldX: -353,
    worldY: 96,
    worldZ: 377,
    maxCaptureRadius: 240,
  },
  {
    id: 'raffles',
    name: '来福士水晶连廊',
    subtitle: '朝天门八塔扬帆与 300m 横向空中水晶连廊',
    worldX: 620,
    worldY: 220,
    worldZ: -495,
    maxCaptureRadius: 960,
  },
  {
    id: 'qiansimen',
    name: '千厮门天梭大桥',
    subtitle: '跨嘉陵江朱红中空天梭双层公轨斜拉桥',
    worldX: -163,
    worldY: 88,
    worldZ: -490,
    maxCaptureRadius: 560,
  },
  {
    id: 'liziba_pierce',
    name: '李子坝轻轨穿楼',
    subtitle: '轨道交通 2 号线穿行 15 层山城商住大楼',
    worldX: -328,
    worldY: 38,
    worldZ: -136,
    maxCaptureRadius: 280,
  },
  {
    id: 'yangtze_cableway',
    name: '长江索道空中客车',
    subtitle: '横跨长江的重庆经典红白跨江客运索道',
    worldX: 525,
    worldY: 56,
    worldZ: 455,
    maxCaptureRadius: 420,
  },
  {
    id: 'grand_theatre',
    name: '江北嘴重庆大剧院',
    subtitle: '嘉陵江北岸孤帆远影双层玻璃折面战舰',
    worldX: -22,
    worldY: 42,
    worldZ: -1022,
    maxCaptureRadius: 960,
  },
];

const ALBUM_STORAGE_KEY = 'cq_photo_album_v1';

/** 从本地存储读取已打卡解锁的地标 ID 集合 */
export function loadUnlockedAlbumIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(ALBUM_STORAGE_KEY);
    if (!raw) {
      return new Set<string>();
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return new Set<string>();
    }
    const valid = new Set(PHOTO_ALBUM_LANDMARKS.map((l) => l.id));
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && valid.has(item)));
  } catch {
    return new Set<string>();
  }
}

/** 持久化已打卡解锁的重庆名片图鉴 */
export function saveUnlockedAlbumIds(ids: Set<string>): void {
  try {
    window.localStorage.setItem(ALBUM_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // 无痕或存储配额受限时保持运行期内存状态
  }
}
