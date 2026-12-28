import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/**
 * 重庆渝中半岛核心示范切片真实地理数据拉取器
 * 中心锚点: 洪崖洞 / 千厮门大桥南桥头 (29.5635°N, 106.5770°E)
 * 覆盖范围: 1800m × 1800m（囊括洪崖洞、千厮门大桥、嘉陵江、江北嘴大剧院、魁星楼、解放碑）
 */
const SLICE_CONFIG = {
  originLat: 29.5635,
  originLon: 106.5770,
  minLat: 29.5554,
  maxLat: 29.5716,
  minLon: 106.5677,
  maxLon: 106.5863,
  demZoom: 15,
};

function lon2tileX(lon, zoom) {
  return Math.floor(((lon + 180) / 360) * Math.pow(2, zoom));
}

function lat2tileY(lat, zoom) {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) *
      Math.pow(2, zoom),
  );
}

async function downloadBuffer(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Citywalk-In-ChongQing-GIS-Pipeline/0.1' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} when fetching ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function fetchDemTiles(cacheDir) {
  const z = SLICE_CONFIG.demZoom;
  const xMin = lon2tileX(SLICE_CONFIG.minLon, z);
  const xMax = lon2tileX(SLICE_CONFIG.maxLon, z);
  const yMin = lat2tileY(SLICE_CONFIG.maxLat, z);
  const yMax = lat2tileY(SLICE_CONFIG.minLat, z);

  const tilesDir = path.join(cacheDir, 'terrarium_z15');
  fs.mkdirSync(tilesDir, { recursive: true });

  const tiles = [];
  for (let x = xMin; x <= xMax; x += 1) {
    for (let y = yMin; y <= yMax; y += 1) {
      const fileName = `${z}_${x}_${y}.png`;
      const filePath = path.join(tilesDir, fileName);
      if (!fs.existsSync(filePath)) {
        const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
        const buf = await downloadBuffer(url);
        fs.writeFileSync(filePath, buf);
      }
      tiles.push({ z, x, y, file: filePath });
    }
  }
  return { zoom: z, xMin, xMax, yMin, yMax, tiles };
}

async function fetchOverpassVectors(cacheDir) {
  const osmFile = path.join(cacheDir, 'yuzhong_osm.json');
  if (fs.existsSync(osmFile) && fs.statSync(osmFile).size > 1024) {
    return JSON.parse(fs.readFileSync(osmFile, 'utf8'));
  }

  const bbox = `${SLICE_CONFIG.minLat},${SLICE_CONFIG.minLon},${SLICE_CONFIG.maxLat},${SLICE_CONFIG.maxLon}`;
  const query = `
[out:json][timeout:45];
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|residential|pedestrian|steps|motorway_link|trunk_link|primary_link)$"](${bbox});
  way["railway"="monorail"](${bbox});
  way["building"](${bbox});
  relation["building"](${bbox});
  way["natural"="water"](${bbox});
  relation["natural"="water"](${bbox});
);
out body;
>;
out skel qt;
`.trim();

  const endpoints = [
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter',
  ];

  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'Citywalk-In-ChongQing-GIS-Pipeline/0.1',
        },
        body: `data=${encodeURIComponent(query)}`,
      });
      if (!res.ok) {
        throw new Error(`Overpass HTTP ${res.status} from ${endpoint}`);
      }
      const data = await res.json();
      fs.writeFileSync(osmFile, JSON.stringify(data), 'utf8');
      return data;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function main() {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const cacheDir = path.join(repoRoot, 'blender', 'raw-exports', 'gis-cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  const demMeta = await fetchDemTiles(cacheDir);
  const osmData = await fetchOverpassVectors(cacheDir);

  const ways = osmData.elements.filter((el) => el.type === 'way');
  const buildings = ways.filter((w) => w.tags && w.tags.building);
  const highways = ways.filter((w) => w.tags && w.tags.highway);
  const monorails = ways.filter((w) => w.tags && w.tags.railway === 'monorail');

  const manifestPath = path.join(cacheDir, 'slice_manifest.json');
  const manifest = {
    slice: SLICE_CONFIG,
    dem: demMeta,
    osmFile: path.join(cacheDir, 'yuzhong_osm.json'),
    stats: {
      totalElements: osmData.elements.length,
      ways: ways.length,
      buildings: buildings.length,
      highways: highways.length,
      monorails: monorails.length,
    },
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log('[gis-pipeline] Manifest ready:', JSON.stringify(manifest.stats));
}

main().catch((err) => {
  console.error('[gis-pipeline] Failed:', err);
  process.exit(1);
});
