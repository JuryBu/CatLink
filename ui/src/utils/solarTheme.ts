import {
  DEFAULT_THEME_SCHEDULE,
  type SolarLocationSnapshot,
  type ThemeSchedule,
  type UiPersonalization,
} from "../api/types.ts";

export interface RawIpGeoPayload {
  ok: boolean;
  latitude?: number | null;
  longitude?: number | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  source?: string | null;
  fetched_at_ms?: number | null;
  error?: string | null;
}

export interface SolarDayTimes {
  sunriseMin: number;
  sunsetMin: number;
  midnightMin: number;
  light_start: string;
  warm_dark_start: string;
  midnight_start: string;
  isPolarFallback: boolean;
}

export interface EffectiveThemeScheduleResult {
  schedule: ThemeSchedule;
  usingSolar: boolean;
  solarTimes: SolarDayTimes | null;
  locationLabel: string | null;
}

const DEFAULT_SUNRISE_MIN = 7 * 60;
const DEFAULT_SUNSET_MIN = 18 * 60 + 30;
const DEFAULT_MIDNIGHT_MIN = 22 * 60 + 30;

const MIN_MIDNIGHT_MIN = 21 * 60;
const MAX_MIDNIGHT_MIN = 23 * 60 + 30;
const SUNSET_TO_MIDNIGHT_OFFSET_MIN = 210;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
// Official zenith for sunrise/sunset: 90 deg + 0.567 deg atmospheric refraction + 0.266 deg solar radius
const SOLAR_ZENITH_RAD = 90.833 * DEG_TO_RAD;

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundCoord(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function formatClockHHMM(totalMinutes: number): string {
  const clamped = clampNumber(Math.round(totalMinutes), 0, 1439);
  const h = String(Math.floor(clamped / 60)).padStart(2, "0");
  const m = String(clamped % 60).padStart(2, "0");
  return `${h}:${m}`;
}

function makeFallbackSolarTimes(): SolarDayTimes {
  return {
    sunriseMin: DEFAULT_SUNRISE_MIN,
    sunsetMin: DEFAULT_SUNSET_MIN,
    midnightMin: DEFAULT_MIDNIGHT_MIN,
    light_start: DEFAULT_THEME_SCHEDULE.light_start,
    warm_dark_start: DEFAULT_THEME_SCHEDULE.warm_dark_start,
    midnight_start: DEFAULT_THEME_SCHEDULE.midnight_start,
    isPolarFallback: true,
  };
}

function computeNoaaSolarParams(
  dayOfYear: number,
  daysInYear: number,
  localHour: number
): { eqtime: number; decl: number } {
  const gamma = ((2 * Math.PI) / daysInYear) * (dayOfYear - 1 + (localHour - 12) / 24);
  const eqtime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);
  return { eqtime, decl };
}

function solveNoaaEventMinutes(
  latRad: number,
  longitude: number,
  tzOffsetMinutes: number,
  dayOfYear: number,
  daysInYear: number,
  isSunrise: boolean
): number | null {
  const solveAtHour = (hour: number): number | null => {
    const { eqtime, decl } = computeNoaaSolarParams(dayOfYear, daysInYear, hour);
    const denom = Math.cos(latRad) * Math.cos(decl);
    if (!Number.isFinite(denom) || Math.abs(denom) < 1e-9) {
      return null;
    }
    const cosHa = Math.cos(SOLAR_ZENITH_RAD) / denom - Math.tan(latRad) * Math.tan(decl);
    if (!Number.isFinite(cosHa) || cosHa > 1 || cosHa < -1) {
      return null;
    }
    const haDeg = Math.acos(cosHa) * RAD_TO_DEG;
    const utcMinutes = isSunrise
      ? 720 - 4 * (longitude + haDeg) - eqtime
      : 720 - 4 * (longitude - haDeg) - eqtime;
    return utcMinutes + tzOffsetMinutes;
  };

  // First pass at local noon, then refine once at the approximate sunrise/sunset hour
  const pass1 = solveAtHour(12);
  if (pass1 === null || !Number.isFinite(pass1)) {
    return null;
  }
  const refinedHour = clampNumber(pass1 / 60, 0, 24);
  const pass2 = solveAtHour(refinedHour);
  return pass2 !== null && Number.isFinite(pass2) ? pass2 : pass1;
}

/**
 * Standard NOAA solar elevation sunrise/sunset calculation (zenith 90.833 deg).
 * Midnight-blue transition is coupled to real sunset within a comfortable evening band [21:00, 23:30].
 */
export function computeSolarDayTimes(
  date: Date,
  latitude: number,
  longitude: number,
  tzOffsetMinutes?: number
): SolarDayTimes {
  if (
    !(date instanceof Date) ||
    !Number.isFinite(date.getTime()) ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return makeFallbackSolarTimes();
  }

  const effectiveTzOffset =
    typeof tzOffsetMinutes === "number" && Number.isFinite(tzOffsetMinutes)
      ? tzOffsetMinutes
      : -date.getTimezoneOffset();

  if (effectiveTzOffset < -720 || effectiveTzOffset > 840) {
    return makeFallbackSolarTimes();
  }

  // Resolve calendar date in the target timezone so calculations are independent of host TZ
  const localWallDate = new Date(date.getTime() + effectiveTzOffset * 60_000);
  const year = localWallDate.getUTCFullYear();
  const month = localWallDate.getUTCMonth();
  const day = localWallDate.getUTCDate();

  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInYear = isLeapYear ? 366 : 365;
  const dayOfYear =
    Math.floor((Date.UTC(year, month, day) - Date.UTC(year, 0, 1)) / 86_400_000) + 1;

  const latRad = latitude * DEG_TO_RAD;
  const sunriseRaw = solveNoaaEventMinutes(
    latRad,
    longitude,
    effectiveTzOffset,
    dayOfYear,
    daysInYear,
    true
  );
  const sunsetRaw = solveNoaaEventMinutes(
    latRad,
    longitude,
    effectiveTzOffset,
    dayOfYear,
    daysInYear,
    false
  );

  if (sunriseRaw === null || sunsetRaw === null) {
    return makeFallbackSolarTimes();
  }

  const sunriseMin = Math.round(sunriseRaw);
  const sunsetMin = Math.round(sunsetRaw);

  // Guard against polar twilight edge cases or extreme mismatched VPN/device timezones
  if (
    sunriseMin < 0 ||
    sunriseMin >= 1440 ||
    sunsetMin < 0 ||
    sunsetMin >= 1440 ||
    sunsetMin <= sunriseMin + 30
  ) {
    return makeFallbackSolarTimes();
  }

  let midnightMin = Math.round(
    clampNumber(sunsetMin + SUNSET_TO_MIDNIGHT_OFFSET_MIN, MIN_MIDNIGHT_MIN, MAX_MIDNIGHT_MIN)
  );
  if (midnightMin <= sunsetMin) {
    midnightMin = Math.min(1439, sunsetMin + 15);
  }

  return {
    sunriseMin,
    sunsetMin,
    midnightMin,
    light_start: formatClockHHMM(sunriseMin),
    warm_dark_start: formatClockHHMM(sunsetMin),
    midnight_start: formatClockHHMM(midnightMin),
    isPolarFallback: false,
  };
}

interface CoordEntry {
  lat: number;
  lon: number;
}

// Public geographic coordinates for major Chinese cities (municipalities, capitals, major prefectures)
const CN_CITY_COORDS: Record<string, CoordEntry> = {
  // Municipalities & SARs
  北京: { lat: 39.9, lon: 116.4 },
  天津: { lat: 39.13, lon: 117.2 },
  上海: { lat: 31.23, lon: 121.47 },
  重庆: { lat: 29.56, lon: 106.55 },
  香港: { lat: 22.32, lon: 114.17 },
  澳门: { lat: 22.2, lon: 113.54 },
  // Taiwan
  台北: { lat: 25.03, lon: 121.56 },
  高雄: { lat: 22.63, lon: 120.3 },
  台中: { lat: 24.15, lon: 120.67 },
  // North China
  石家庄: { lat: 38.04, lon: 114.51 },
  唐山: { lat: 39.63, lon: 118.18 },
  保定: { lat: 38.87, lon: 115.46 },
  廊坊: { lat: 39.54, lon: 116.68 },
  秦皇岛: { lat: 39.94, lon: 119.6 },
  邯郸: { lat: 36.63, lon: 114.49 },
  太原: { lat: 37.87, lon: 112.55 },
  大同: { lat: 40.08, lon: 113.3 },
  呼和浩特: { lat: 40.84, lon: 111.75 },
  包头: { lat: 40.66, lon: 109.84 },
  鄂尔多斯: { lat: 39.61, lon: 109.78 },
  // Northeast China
  沈阳: { lat: 41.8, lon: 123.43 },
  大连: { lat: 38.91, lon: 121.61 },
  鞍山: { lat: 41.11, lon: 122.99 },
  长春: { lat: 43.82, lon: 125.32 },
  吉林: { lat: 43.84, lon: 126.55 },
  哈尔滨: { lat: 45.8, lon: 126.53 },
  大庆: { lat: 46.59, lon: 125.1 },
  齐齐哈尔: { lat: 47.35, lon: 123.92 },
  // East China
  南京: { lat: 32.06, lon: 118.8 },
  苏州: { lat: 31.3, lon: 120.59 },
  无锡: { lat: 31.49, lon: 120.31 },
  常州: { lat: 31.81, lon: 119.97 },
  南通: { lat: 31.98, lon: 120.89 },
  徐州: { lat: 34.21, lon: 117.28 },
  扬州: { lat: 32.39, lon: 119.41 },
  盐城: { lat: 33.35, lon: 120.16 },
  镇江: { lat: 32.19, lon: 119.43 },
  连云港: { lat: 34.6, lon: 119.22 },
  杭州: { lat: 30.27, lon: 120.15 },
  宁波: { lat: 29.87, lon: 121.54 },
  温州: { lat: 28.0, lon: 120.7 },
  嘉兴: { lat: 30.75, lon: 120.76 },
  绍兴: { lat: 30.03, lon: 120.58 },
  金华: { lat: 29.08, lon: 119.65 },
  台州: { lat: 28.66, lon: 121.42 },
  湖州: { lat: 30.89, lon: 120.09 },
  合肥: { lat: 31.82, lon: 117.23 },
  芜湖: { lat: 31.35, lon: 118.43 },
  蚌埠: { lat: 32.92, lon: 117.39 },
  福州: { lat: 26.07, lon: 119.3 },
  厦门: { lat: 24.48, lon: 118.09 },
  泉州: { lat: 24.87, lon: 118.68 },
  漳州: { lat: 24.51, lon: 117.65 },
  南昌: { lat: 28.68, lon: 115.86 },
  赣州: { lat: 25.83, lon: 114.93 },
  九江: { lat: 29.71, lon: 116.0 },
  济南: { lat: 36.65, lon: 117.12 },
  青岛: { lat: 36.07, lon: 120.38 },
  烟台: { lat: 37.46, lon: 121.45 },
  潍坊: { lat: 36.71, lon: 119.16 },
  威海: { lat: 37.51, lon: 122.12 },
  临沂: { lat: 35.1, lon: 118.36 },
  淄博: { lat: 36.81, lon: 118.05 },
  // Central China
  郑州: { lat: 34.75, lon: 113.62 },
  洛阳: { lat: 34.62, lon: 112.45 },
  开封: { lat: 34.8, lon: 114.31 },
  南阳: { lat: 32.99, lon: 112.53 },
  武汉: { lat: 30.59, lon: 114.31 },
  宜昌: { lat: 30.69, lon: 111.29 },
  襄阳: { lat: 32.01, lon: 112.12 },
  荆州: { lat: 30.33, lon: 112.24 },
  长沙: { lat: 28.23, lon: 112.94 },
  株洲: { lat: 27.83, lon: 113.13 },
  衡阳: { lat: 26.89, lon: 112.57 },
  岳阳: { lat: 29.36, lon: 113.13 },
  // South China
  广州: { lat: 23.13, lon: 113.26 },
  深圳: { lat: 22.54, lon: 114.06 },
  佛山: { lat: 23.02, lon: 113.12 },
  东莞: { lat: 23.02, lon: 113.75 },
  珠海: { lat: 22.27, lon: 113.58 },
  中山: { lat: 22.52, lon: 113.39 },
  惠州: { lat: 23.11, lon: 114.42 },
  汕头: { lat: 23.35, lon: 116.68 },
  湛江: { lat: 21.27, lon: 110.36 },
  江门: { lat: 22.58, lon: 113.08 },
  南宁: { lat: 22.82, lon: 108.37 },
  桂林: { lat: 25.27, lon: 110.29 },
  柳州: { lat: 24.33, lon: 109.43 },
  海口: { lat: 20.04, lon: 110.2 },
  三亚: { lat: 18.25, lon: 109.51 },
  // Southwest China
  成都: { lat: 30.57, lon: 104.07 },
  绵阳: { lat: 31.47, lon: 104.68 },
  宜宾: { lat: 28.75, lon: 104.64 },
  乐山: { lat: 29.55, lon: 103.77 },
  泸州: { lat: 28.87, lon: 105.44 },
  贵阳: { lat: 26.65, lon: 106.63 },
  遵义: { lat: 27.73, lon: 106.93 },
  昆明: { lat: 25.04, lon: 102.71 },
  大理: { lat: 25.61, lon: 100.27 },
  丽江: { lat: 26.86, lon: 100.23 },
  拉萨: { lat: 29.65, lon: 91.11 },
  // Northwest China
  西安: { lat: 34.34, lon: 108.94 },
  咸阳: { lat: 34.33, lon: 108.71 },
  宝鸡: { lat: 34.36, lon: 107.24 },
  兰州: { lat: 36.06, lon: 103.83 },
  天水: { lat: 34.58, lon: 105.72 },
  西宁: { lat: 36.62, lon: 101.78 },
  银川: { lat: 38.49, lon: 106.23 },
  乌鲁木齐: { lat: 43.83, lon: 87.62 },
  喀什: { lat: 39.47, lon: 75.99 },
  克拉玛依: { lat: 45.58, lon: 84.89 },
};

// All 34 provincial-level administrative divisions mapped to their capital / primary city coordinates
const CN_PROVINCE_COORDS: Record<string, CoordEntry> = {
  北京: CN_CITY_COORDS["北京"],
  天津: CN_CITY_COORDS["天津"],
  上海: CN_CITY_COORDS["上海"],
  重庆: CN_CITY_COORDS["重庆"],
  香港: CN_CITY_COORDS["香港"],
  澳门: CN_CITY_COORDS["澳门"],
  台湾: CN_CITY_COORDS["台北"],
  河北: CN_CITY_COORDS["石家庄"],
  山西: CN_CITY_COORDS["太原"],
  内蒙古: CN_CITY_COORDS["呼和浩特"],
  辽宁: CN_CITY_COORDS["沈阳"],
  吉林: CN_CITY_COORDS["长春"],
  黑龙江: CN_CITY_COORDS["哈尔滨"],
  江苏: CN_CITY_COORDS["南京"],
  浙江: CN_CITY_COORDS["杭州"],
  安徽: CN_CITY_COORDS["合肥"],
  福建: CN_CITY_COORDS["福州"],
  江西: CN_CITY_COORDS["南昌"],
  山东: CN_CITY_COORDS["济南"],
  河南: CN_CITY_COORDS["郑州"],
  湖北: CN_CITY_COORDS["武汉"],
  湖南: CN_CITY_COORDS["长沙"],
  广东: CN_CITY_COORDS["广州"],
  广西: CN_CITY_COORDS["南宁"],
  海南: CN_CITY_COORDS["海口"],
  四川: CN_CITY_COORDS["成都"],
  贵州: CN_CITY_COORDS["贵阳"],
  云南: CN_CITY_COORDS["昆明"],
  西藏: CN_CITY_COORDS["拉萨"],
  陕西: CN_CITY_COORDS["西安"],
  甘肃: CN_CITY_COORDS["兰州"],
  青海: CN_CITY_COORDS["西宁"],
  宁夏: CN_CITY_COORDS["银川"],
  新疆: CN_CITY_COORDS["乌鲁木齐"],
};

// Common romanized / international city aliases for IP endpoints returning English names
const LATIN_PLACE_COORDS: Record<string, CoordEntry> = {
  beijing: CN_CITY_COORDS["北京"],
  shanghai: CN_CITY_COORDS["上海"],
  tianjin: CN_CITY_COORDS["天津"],
  chongqing: CN_CITY_COORDS["重庆"],
  nanjing: CN_CITY_COORDS["南京"],
  suzhou: CN_CITY_COORDS["苏州"],
  hangzhou: CN_CITY_COORDS["杭州"],
  ningbo: CN_CITY_COORDS["宁波"],
  guangzhou: CN_CITY_COORDS["广州"],
  shenzhen: CN_CITY_COORDS["深圳"],
  chengdu: CN_CITY_COORDS["成都"],
  wuhan: CN_CITY_COORDS["武汉"],
  xian: CN_CITY_COORDS["西安"],
  "xi'an": CN_CITY_COORDS["西安"],
  changsha: CN_CITY_COORDS["长沙"],
  zhengzhou: CN_CITY_COORDS["郑州"],
  jinan: CN_CITY_COORDS["济南"],
  qingdao: CN_CITY_COORDS["青岛"],
  hefei: CN_CITY_COORDS["合肥"],
  fuzhou: CN_CITY_COORDS["福州"],
  xiamen: CN_CITY_COORDS["厦门"],
  shenyang: CN_CITY_COORDS["沈阳"],
  dalian: CN_CITY_COORDS["大连"],
  harbin: CN_CITY_COORDS["哈尔滨"],
  changchun: CN_CITY_COORDS["长春"],
  kunming: CN_CITY_COORDS["昆明"],
  lhasa: CN_CITY_COORDS["拉萨"],
  urumqi: CN_CITY_COORDS["乌鲁木齐"],
  "hong kong": CN_CITY_COORDS["香港"],
  macau: CN_CITY_COORDS["澳门"],
  macao: CN_CITY_COORDS["澳门"],
  taipei: CN_CITY_COORDS["台北"],
  jiangsu: CN_PROVINCE_COORDS["江苏"],
  zhejiang: CN_PROVINCE_COORDS["浙江"],
  guangdong: CN_PROVINCE_COORDS["广东"],
  sichuan: CN_PROVINCE_COORDS["四川"],
  shandong: CN_PROVINCE_COORDS["山东"],
  tokyo: { lat: 35.68, lon: 139.65 },
  osaka: { lat: 34.69, lon: 135.5 },
  seoul: { lat: 37.57, lon: 126.98 },
  singapore: { lat: 1.35, lon: 103.82 },
  london: { lat: 51.51, lon: -0.13 },
  paris: { lat: 48.86, lon: 2.35 },
  "new york": { lat: 40.71, lon: -74.01 },
  "san francisco": { lat: 37.77, lon: -122.42 },
  "los angeles": { lat: 34.05, lon: -118.24 },
  sydney: { lat: -33.87, lon: 151.21 },
};

const SORTED_CN_CITY_KEYS = Object.keys(CN_CITY_COORDS).sort((a, b) => b.length - a.length);
const SORTED_CN_PROVINCE_KEYS = Object.keys(CN_PROVINCE_COORDS).sort((a, b) => b.length - a.length);

const IP_LITERAL_RE =
  /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]{2,}:[0-9a-f:]+)$/i;
const PLACEHOLDER_RE =
  /^(?:unknown|null|none|n\/a|na|undefined|localhost|0|-+|未知|局域网|内网|内网ip|本机地址|保留地址)$/i;
const HAS_CJK_RE = /[\u4e00-\u9fff]/;

function isIpv4Literal(candidate: string): boolean {
  const parts = candidate.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isIpv6Literal(rawCandidate: string): boolean {
  const candidate = rawCandidate.split("%")[0];
  if (!candidate || !candidate.includes(":")) return false;
  const colonCount = (candidate.match(/:/g) || []).length;
  if (colonCount < 2) return false;

  const splitCompressed = candidate.split("::");
  if (splitCompressed.length > 2) return false;

  const hasCompression = splitCompressed.length === 2;
  const leftGroups = splitCompressed[0] ? splitCompressed[0].split(":") : [];
  const rightGroups =
    hasCompression && splitCompressed[1] ? splitCompressed[1].split(":") : [];

  const countGroups = (groups: string[], allowTrailingIpv4: boolean): number | null => {
    let count = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      if (!group) return null;
      if (allowTrailingIpv4 && i === groups.length - 1 && group.includes(".")) {
        if (!isIpv4Literal(group)) return null;
        count += 2;
      } else if (/^[0-9a-f]{1,4}$/i.test(group)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };

  const leftCount = countGroups(leftGroups, !hasCompression);
  if (leftCount === null) return false;
  const rightCount = hasCompression ? countGroups(rightGroups, true) : 0;
  if (rightCount === null) return false;

  const totalGroups = leftCount + rightCount;
  return hasCompression ? totalGroups < 8 : totalGroups === 8;
}

function containsIpAddress(text: string): boolean {
  if (IP_LITERAL_RE.test(text)) return true;
  if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text)) return true;
  const candidates = text.match(/[0-9a-f:.]+/gi);
  if (candidates) {
    for (const cand of candidates) {
      if (cand.includes(":") && isIpv6Literal(cand)) {
        return true;
      }
      if (cand.includes(".") && isIpv4Literal(cand)) {
        return true;
      }
    }
  }
  return false;
}

function sanitizePlaceToken(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 64) return "";
  if (PLACEHOLDER_RE.test(trimmed) || containsIpAddress(trimmed)) return "";
  return trimmed;
}

function stripChineseAdminSuffix(name: string): string {
  return name
    .replace(/(?:维吾尔自治区|壮族自治区|回族自治区|特别行政区|自治区|自治州|地区|林区|省|市|盟)$/g, "")
    .trim();
}

function lookupCoordsInTable(
  rawToken: string,
  cnTable: Record<string, CoordEntry>,
  sortedCnKeys: string[]
): CoordEntry | null {
  const token = sanitizePlaceToken(rawToken);
  if (!token) return null;

  const stripped = stripChineseAdminSuffix(token);
  if (stripped && cnTable[stripped]) {
    return cnTable[stripped];
  }
  if (cnTable[token]) {
    return cnTable[token];
  }

  // Substring match for strings like "中国江苏省南京市" or "北京市朝阳区"
  for (const key of sortedCnKeys) {
    if (key.length >= 2 && (token.includes(key) || (stripped && stripped.includes(key)))) {
      return cnTable[key];
    }
  }

  const lower = token.toLowerCase();
  if (LATIN_PLACE_COORDS[lower]) {
    return LATIN_PLACE_COORDS[lower];
  }
  const strippedEn = lower.replace(/\s+(?:city|province|municipality|sar|prefecture)$/i, "").trim();
  if (strippedEn && LATIN_PLACE_COORDS[strippedEn]) {
    return LATIN_PLACE_COORDS[strippedEn];
  }

  return null;
}

/**
 * Fallback coordinate resolver for Chinese/global IP APIs (e.g. pconline / tencent)
 * that only return city/region names without latitude/longitude.
 */
export function resolveCoordinatesByPlaceName(
  city?: string,
  region?: string,
  country?: string
): { latitude: number; longitude: number } | null {
  const cityHit =
    (city && lookupCoordsInTable(city, CN_CITY_COORDS, SORTED_CN_CITY_KEYS)) ||
    (city && lookupCoordsInTable(city, CN_PROVINCE_COORDS, SORTED_CN_PROVINCE_KEYS));
  if (cityHit) {
    return { latitude: roundCoord(cityHit.lat), longitude: roundCoord(cityHit.lon) };
  }

  const regionHit =
    (region && lookupCoordsInTable(region, CN_PROVINCE_COORDS, SORTED_CN_PROVINCE_KEYS)) ||
    (region && lookupCoordsInTable(region, CN_CITY_COORDS, SORTED_CN_CITY_KEYS));
  if (regionHit) {
    return { latitude: roundCoord(regionHit.lat), longitude: roundCoord(regionHit.lon) };
  }

  if (country) {
    const cleanCountry = sanitizePlaceToken(country);
    const lowerCountry = cleanCountry.toLowerCase();
    if (lowerCountry === "singapore" || cleanCountry === "新加坡") {
      const sg = LATIN_PLACE_COORDS["singapore"];
      return { latitude: roundCoord(sg.lat), longitude: roundCoord(sg.lon) };
    }
    if (lowerCountry === "hong kong" || cleanCountry === "香港") {
      const hk = CN_CITY_COORDS["香港"];
      return { latitude: roundCoord(hk.lat), longitude: roundCoord(hk.lon) };
    }
    if (lowerCountry === "macau" || lowerCountry === "macao" || cleanCountry === "澳门") {
      const mo = CN_CITY_COORDS["澳门"];
      return { latitude: roundCoord(mo.lat), longitude: roundCoord(mo.lon) };
    }
  }

  return null;
}

function buildFriendlyLocationLabel(
  rawCity?: string | null,
  rawRegion?: string | null,
  rawCountry?: string | null
): string {
  const city = sanitizePlaceToken(rawCity);
  const region = sanitizePlaceToken(rawRegion);
  const country = sanitizePlaceToken(rawCountry);

  const isCjk = HAS_CJK_RE.test(city) || HAS_CJK_RE.test(region) || HAS_CJK_RE.test(country);
  if (isCjk) {
    const cleanCity = stripChineseAdminSuffix(city) || city;
    const cleanRegion = stripChineseAdminSuffix(region) || region;
    const cleanCountry = country;

    if (cleanRegion && cleanCity) {
      if (cleanRegion === cleanCity || cleanCity.includes(cleanRegion)) {
        return cleanCity;
      }
      if (cleanRegion.includes(cleanCity)) {
        return cleanRegion;
      }
      return `${cleanRegion} · ${cleanCity}`;
    }
    if (cleanCity) return cleanCity;
    if (cleanRegion) return cleanRegion;
    if (cleanCountry) return cleanCountry;
    return "当前所在地";
  }

  // Non-CJK / international display: e.g. "Tokyo, Japan"
  const parts: string[] = [];
  const pushUnique = (val: string) => {
    if (!val) return;
    if (!parts.some((p) => p.toLowerCase() === val.toLowerCase())) {
      parts.push(val);
    }
  };

  if (city) {
    pushUnique(city);
    if (country) {
      pushUnique(country);
    } else if (region) {
      pushUnique(region);
    }
  } else if (region) {
    pushUnique(region);
    if (country) pushUnique(country);
  } else if (country) {
    pushUnique(country);
  }

  return parts.length > 0 ? parts.join(", ") : "当前所在地";
}

function sanitizeSourceTag(rawSource: unknown): string | undefined {
  if (typeof rawSource !== "string") return undefined;
  const trimmed = rawSource.trim();
  if (!trimmed || trimmed.length > 32) return undefined;
  if (containsIpAddress(trimmed)) return undefined;
  return trimmed;
}

function isValidNonZeroCoords(lat: unknown, lon: unknown): lat is number {
  if (typeof lat !== "number" || typeof lon !== "number") return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  if (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6) return false;
  return true;
}

/**
 * Normalize raw IP geolocation response into a privacy-safe coarse snapshot.
 * Never persists or forwards any IP address.
 */
export function normalizeSolarLocation(
  raw: RawIpGeoPayload | null | undefined,
  nowMs: number = Date.now()
): SolarLocationSnapshot | null {
  if (!raw || typeof raw !== "object" || raw.ok === false) {
    return null;
  }

  let latitude = 0;
  let longitude = 0;
  let hasValidRoundedCoords = false;

  if (isValidNonZeroCoords(raw.latitude, raw.longitude)) {
    const roundedLat = roundCoord(raw.latitude);
    const roundedLon = roundCoord(raw.longitude as number);
    if (!(roundedLat === 0 && roundedLon === 0)) {
      latitude = roundedLat;
      longitude = roundedLon;
      hasValidRoundedCoords = true;
    }
  }

  if (!hasValidRoundedCoords) {
    const resolved = resolveCoordinatesByPlaceName(
      raw.city ?? undefined,
      raw.region ?? undefined,
      raw.country ?? undefined
    );
    if (!resolved || (resolved.latitude === 0 && resolved.longitude === 0)) {
      return null;
    }
    latitude = resolved.latitude;
    longitude = resolved.longitude;
  }

  const label = buildFriendlyLocationLabel(raw.city, raw.region, raw.country);
  const source = sanitizeSourceTag(raw.source);
  const updatedAt =
    typeof raw.fetched_at_ms === "number" && Number.isFinite(raw.fetched_at_ms) && raw.fetched_at_ms > 0
      ? Math.round(raw.fetched_at_ms)
      : Math.round(nowMs);

  return {
    latitude,
    longitude,
    label,
    ...(source ? { source } : {}),
    updated_at_ms: updatedAt,
  };
}

/**
 * Validate and sanitize persisted or remote-synced SolarLocationSnapshot.
 * Strips unknown properties and rejects malformed or IP-bearing labels.
 */
export function sanitizeSolarLocationSnapshot(raw: unknown): SolarLocationSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const lat = obj.latitude;
  const lon = obj.longitude;
  if (!isValidNonZeroCoords(lat, lon)) return null;
  const roundedLat = roundCoord(lat);
  const roundedLon = roundCoord(lon as number);
  if (roundedLat === 0 && roundedLon === 0) return null;

  const label = sanitizePlaceToken(typeof obj.label === "string" ? obj.label : "") || "当前所在地";
  const source = sanitizeSourceTag(obj.source);
  const updatedRaw = obj.updated_at_ms;
  const updatedAt =
    typeof updatedRaw === "number" && Number.isFinite(updatedRaw) && updatedRaw > 0
      ? Math.round(updatedRaw)
      : 0;

  return {
    latitude: roundedLat,
    longitude: roundedLon,
    label,
    ...(source ? { source } : {}),
    updated_at_ms: updatedAt,
  };
}

/**
 * Resolve the effective 3-segment theme schedule.
 * When solar auto-adaptation is enabled and a valid location snapshot exists,
 * computes real sunrise/sunset/midnight times for `now`; otherwise falls back to `theme_schedule`.
 */
export function resolveEffectiveThemeSchedule(
  personalization: Pick<UiPersonalization, "theme_schedule" | "theme_auto_solar" | "solar_location">,
  now: Date = new Date(),
  tzOffsetMinutes?: number
): EffectiveThemeScheduleResult {
  const fallbackSchedule = personalization.theme_schedule || DEFAULT_THEME_SCHEDULE;
  if (personalization.theme_auto_solar === false) {
    return {
      schedule: fallbackSchedule,
      usingSolar: false,
      solarTimes: null,
      locationLabel: null,
    };
  }

  const loc = sanitizeSolarLocationSnapshot(personalization.solar_location);
  if (!loc) {
    return {
      schedule: fallbackSchedule,
      usingSolar: false,
      solarTimes: null,
      locationLabel: null,
    };
  }

  const solarTimes = computeSolarDayTimes(now, loc.latitude, loc.longitude, tzOffsetMinutes);
  return {
    schedule: {
      light_start: solarTimes.light_start,
      warm_dark_start: solarTimes.warm_dark_start,
      midnight_start: solarTimes.midnight_start,
    },
    usingSolar: true,
    solarTimes,
    locationLabel: loc.label,
  };
}
