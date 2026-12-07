import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSolarDayTimes,
  normalizeSolarLocation,
  resolveCoordinatesByPlaceName,
  resolveEffectiveThemeSchedule,
  sanitizeSolarLocationSnapshot,
  type RawIpGeoPayload,
} from "./solarTheme.ts";
import { DEFAULT_THEME_SCHEDULE } from "../api/types.ts";

function assertMinutesNear(actual: number, expectedHhmm: string, toleranceMin: number, label: string) {
  const [h, m] = expectedHhmm.split(":").map(Number);
  const expectedMin = h * 60 + m;
  const diff = Math.abs(actual - expectedMin);
  assert.ok(
    diff <= toleranceMin,
    `${label}: expected around ${expectedHhmm} (${expectedMin}m ±${toleranceMin}m), got ${actual}m (diff=${diff}m)`
  );
}

test("computeSolarDayTimes matches real astronomical sunrise/sunset across cities and seasons", () => {
  // Winter: 2026-12-08
  const winterUtc = new Date("2026-12-08T04:00:00Z");

  // Nanjing (32.06N, 118.80E, UTC+8): sunrise ~06:51, sunset ~17:01, midnight clamped to 21:00
  const nanjingWinter = computeSolarDayTimes(winterUtc, 32.06, 118.8, 480);
  assert.equal(nanjingWinter.isPolarFallback, false);
  assertMinutesNear(nanjingWinter.sunriseMin, "06:51", 4, "Nanjing winter sunrise");
  assertMinutesNear(nanjingWinter.sunsetMin, "17:01", 4, "Nanjing winter sunset");
  assert.equal(nanjingWinter.midnight_start, "21:00");

  // Beijing (39.90N, 116.40E, UTC+8): sunrise ~07:24, sunset ~16:49
  const beijingWinter = computeSolarDayTimes(winterUtc, 39.9, 116.4, 480);
  assert.equal(beijingWinter.isPolarFallback, false);
  assertMinutesNear(beijingWinter.sunriseMin, "07:24", 4, "Beijing winter sunrise");
  assertMinutesNear(beijingWinter.sunsetMin, "16:49", 4, "Beijing winter sunset");
  assert.equal(beijingWinter.midnight_start, "21:00");

  // Harbin (45.80N, 126.53E, UTC+8): sunrise ~07:03, sunset ~15:50
  const harbinWinter = computeSolarDayTimes(winterUtc, 45.8, 126.53, 480);
  assert.equal(harbinWinter.isPolarFallback, false);
  assertMinutesNear(harbinWinter.sunriseMin, "07:03", 4, "Harbin winter sunrise");
  assertMinutesNear(harbinWinter.sunsetMin, "15:50", 4, "Harbin winter sunset");
  assert.equal(harbinWinter.midnight_start, "21:00");

  // Lhasa (29.65N, 91.11E, UTC+8): sunrise ~08:36, sunset ~18:58, midnight ~22:28
  const lhasaWinter = computeSolarDayTimes(winterUtc, 29.65, 91.11, 480);
  assert.equal(lhasaWinter.isPolarFallback, false);
  assertMinutesNear(lhasaWinter.sunriseMin, "08:36", 4, "Lhasa winter sunrise");
  assertMinutesNear(lhasaWinter.sunsetMin, "18:58", 4, "Lhasa winter sunset");
  assertMinutesNear(lhasaWinter.midnightMin, "22:28", 4, "Lhasa winter midnight");

  // Tokyo (35.68N, 139.65E, UTC+9): sunrise ~06:38, sunset ~16:28
  const tokyoWinter = computeSolarDayTimes(winterUtc, 35.68, 139.65, 540);
  assert.equal(tokyoWinter.isPolarFallback, false);
  assertMinutesNear(tokyoWinter.sunriseMin, "06:38", 4, "Tokyo winter sunrise");
  assertMinutesNear(tokyoWinter.sunsetMin, "16:28", 4, "Tokyo winter sunset");
  assert.equal(tokyoWinter.midnight_start, "21:00");

  // Summer solstice: 2026-06-21
  const summerUtc = new Date("2026-06-21T04:00:00Z");

  // Nanjing summer: sunrise ~04:58, sunset ~19:14, midnight ~22:44
  const nanjingSummer = computeSolarDayTimes(summerUtc, 32.06, 118.8, 480);
  assert.equal(nanjingSummer.isPolarFallback, false);
  assertMinutesNear(nanjingSummer.sunriseMin, "04:58", 4, "Nanjing summer sunrise");
  assertMinutesNear(nanjingSummer.sunsetMin, "19:14", 4, "Nanjing summer sunset");
  assertMinutesNear(nanjingSummer.midnightMin, "22:44", 4, "Nanjing summer midnight");

  // Beijing summer: sunrise ~04:46, sunset ~19:46, midnight ~23:16
  const beijingSummer = computeSolarDayTimes(summerUtc, 39.9, 116.4, 480);
  assert.equal(beijingSummer.isPolarFallback, false);
  assertMinutesNear(beijingSummer.sunriseMin, "04:46", 4, "Beijing summer sunrise");
  assertMinutesNear(beijingSummer.sunsetMin, "19:46", 4, "Beijing summer sunset");
  assertMinutesNear(beijingSummer.midnightMin, "23:16", 4, "Beijing summer midnight");

  // Harbin summer: sunrise ~03:42, sunset ~19:27, midnight ~22:57
  const harbinSummer = computeSolarDayTimes(summerUtc, 45.8, 126.53, 480);
  assert.equal(harbinSummer.isPolarFallback, false);
  assertMinutesNear(harbinSummer.sunriseMin, "03:42", 4, "Harbin summer sunrise");
  assertMinutesNear(harbinSummer.sunsetMin, "19:27", 4, "Harbin summer sunset");
  assertMinutesNear(harbinSummer.midnightMin, "22:57", 4, "Harbin summer midnight");

  // Lhasa summer: sunrise ~06:55, sunset ~20:59 -> sunset + 210m clamped to 23:30
  const lhasaSummer = computeSolarDayTimes(summerUtc, 29.65, 91.11, 480);
  assert.equal(lhasaSummer.isPolarFallback, false);
  assertMinutesNear(lhasaSummer.sunriseMin, "06:55", 4, "Lhasa summer sunrise");
  assertMinutesNear(lhasaSummer.sunsetMin, "20:59", 4, "Lhasa summer sunset");
  assert.equal(lhasaSummer.midnight_start, "23:30");

  // Tokyo summer (UTC+9): sunrise ~04:26, sunset ~19:00, midnight ~22:30
  const tokyoSummer = computeSolarDayTimes(summerUtc, 35.68, 139.65, 540);
  assert.equal(tokyoSummer.isPolarFallback, false);
  assertMinutesNear(tokyoSummer.sunriseMin, "04:26", 4, "Tokyo summer sunrise");
  assertMinutesNear(tokyoSummer.sunsetMin, "19:00", 4, "Tokyo summer sunset");
  assertMinutesNear(tokyoSummer.midnightMin, "22:30", 4, "Tokyo summer midnight");
});

test("computeSolarDayTimes safely falls back on polar day/night and invalid inputs without NaN", () => {
  // Polar day (Svalbard 78N in June)
  const polarDay = computeSolarDayTimes(new Date("2026-06-21T12:00:00Z"), 78.22, 15.63, 120);
  assert.equal(polarDay.isPolarFallback, true);
  assert.equal(polarDay.light_start, DEFAULT_THEME_SCHEDULE.light_start);
  assert.equal(polarDay.warm_dark_start, DEFAULT_THEME_SCHEDULE.warm_dark_start);
  assert.equal(polarDay.midnight_start, DEFAULT_THEME_SCHEDULE.midnight_start);
  assert.ok(Number.isFinite(polarDay.sunriseMin));
  assert.ok(Number.isFinite(polarDay.sunsetMin));
  assert.ok(Number.isFinite(polarDay.midnightMin));

  // Polar night (Svalbard 78N in December)
  const polarNight = computeSolarDayTimes(new Date("2026-12-21T12:00:00Z"), 78.22, 15.63, 60);
  assert.equal(polarNight.isPolarFallback, true);
  assert.equal(polarNight.light_start, "07:00");
  assert.equal(polarNight.warm_dark_start, "18:30");
  assert.equal(polarNight.midnight_start, "22:30");

  // Invalid coordinates / invalid date
  const badLat = computeSolarDayTimes(new Date("2026-06-21T04:00:00Z"), Number.NaN, 118.8, 480);
  assert.equal(badLat.isPolarFallback, true);
  const outOfRange = computeSolarDayTimes(new Date("2026-06-21T04:00:00Z"), 95, 200, 480);
  assert.equal(outOfRange.isPolarFallback, true);
  const badDate = computeSolarDayTimes(new Date("invalid"), 32.06, 118.8, 480);
  assert.equal(badDate.isPolarFallback, true);
});

test("resolveCoordinatesByPlaceName resolves Chinese provinces, cities, suffixes and English aliases", () => {
  const nj = resolveCoordinatesByPlaceName("南京市", "江苏省", "中国");
  assert.ok(nj);
  assert.equal(nj.latitude, 32.06);
  assert.equal(nj.longitude, 118.8);

  // Suffix stripping for autonomous regions and SARs
  const urumqi = resolveCoordinatesByPlaceName(undefined, "新疆维吾尔自治区", "中国");
  assert.ok(urumqi);
  assert.equal(urumqi.latitude, 43.83);
  assert.equal(urumqi.longitude, 87.62);

  const hk = resolveCoordinatesByPlaceName("香港特别行政区", "香港特别行政区", "中国");
  assert.ok(hk);
  assert.equal(hk.latitude, 22.32);

  // Small unlisted county falls back to province capital coordinates
  const countyFallback = resolveCoordinatesByPlaceName("某测试县", "四川省", "中国");
  assert.ok(countyFallback);
  assert.equal(countyFallback.latitude, 30.57);
  assert.equal(countyFallback.longitude, 104.07);

  // Substring match and English alias
  const substringHit = resolveCoordinatesByPlaceName("中国江苏省苏州市姑苏区");
  assert.ok(substringHit);
  assert.equal(substringHit.latitude, 31.3);

  const enHit = resolveCoordinatesByPlaceName("Tokyo", "Tokyo", "Japan");
  assert.ok(enHit);
  assert.equal(enHit.latitude, 35.68);
  assert.equal(enHit.longitude, 139.65);

  assert.equal(resolveCoordinatesByPlaceName("UnknownCity", "UnknownRegion"), null);

  // Verify all 34 Chinese provincial-level divisions resolve cleanly
  const all34Regions = [
    "北京市", "天津市", "上海市", "重庆市", "香港特别行政区", "澳门特别行政区", "台湾省",
    "河北省", "山西省", "内蒙古自治区", "辽宁省", "吉林省", "黑龙江省",
    "江苏省", "浙江省", "安徽省", "福建省", "江西省", "山东省",
    "河南省", "湖北省", "湖南省", "广东省", "广西壮族自治区", "海南省",
    "四川省", "贵州省", "云南省", "西藏自治区",
    "陕西省", "甘肃省", "青海省", "宁夏回族自治区", "新疆维吾尔自治区",
  ];
  for (const regionName of all34Regions) {
    const hit = resolveCoordinatesByPlaceName(undefined, regionName, "中国");
    assert.ok(hit, `Expected coordinates for ${regionName}`);
    assert.ok(hit.latitude > 15 && hit.latitude < 55, `Latitude range for ${regionName}`);
    assert.ok(hit.longitude > 70 && hit.longitude < 140, `Longitude range for ${regionName}`);
  }
});

test("normalizeSolarLocation deduplicates labels, rounds coordinates, and never forwards IP strings", () => {
  const rawCnWithExtraIp = {
    ok: true,
    ip: "203.0.113.10",
    latitude: 32.061723,
    longitude: 118.796877,
    city: "南京市",
    region: "江苏省",
    country: "中国",
    source: "ipwho.is",
    fetched_at_ms: 1_760_000_000_000,
    error: null,
  } as RawIpGeoPayload & { ip: string };

  const normCn = normalizeSolarLocation(rawCnWithExtraIp);
  assert.ok(normCn);
  assert.equal(normCn.latitude, 32.06);
  assert.equal(normCn.longitude, 118.8);
  assert.equal(normCn.label, "江苏 · 南京");
  assert.equal(normCn.source, "ipwho.is");
  assert.equal(normCn.updated_at_ms, 1_760_000_000_000);
  assert.equal("ip" in (normCn as unknown as Record<string, unknown>), false);
  assert.equal(JSON.stringify(normCn).includes("203.0.113.10"), false);

  // Duplicate municipality name collapses: "上海市" + "上海市" -> "上海"
  const normShanghai = normalizeSolarLocation({
    ok: true,
    latitude: null,
    longitude: null,
    city: "上海市",
    region: "上海市",
    country: "中国",
    source: "pconline",
    fetched_at_ms: 1_760_000_000_123,
    error: null,
  });
  assert.ok(normShanghai);
  assert.equal(normShanghai.label, "上海");
  assert.equal(normShanghai.latitude, 31.23);
  assert.equal(normShanghai.longitude, 121.47);

  // International city label
  const normTokyo = normalizeSolarLocation({
    ok: true,
    latitude: 35.6895,
    longitude: 139.6917,
    city: "Tokyo",
    region: "Tokyo",
    country: "Japan",
    source: "geojs",
    fetched_at_ms: 1_760_000_000_999,
    error: null,
  });
  assert.ok(normTokyo);
  assert.equal(normTokyo.label, "Tokyo, Japan");

  // IP literal accidentally placed in city/source is stripped
  const ipInFields = normalizeSolarLocation({
    ok: true,
    latitude: 39.9,
    longitude: 116.4,
    city: "203.0.113.10",
    region: "",
    country: "",
    source: "203.0.113.10",
    fetched_at_ms: 1_760_000_001_000,
    error: null,
  });
  assert.ok(ipInFields);
  assert.equal(ipInFields.label, "当前所在地");
  assert.equal(ipInFields.source, undefined);
  assert.equal(JSON.stringify(ipInFields).includes("203.0.113.10"), false);

  // Failed response returns null
  assert.equal(
    normalizeSolarLocation({
      ok: false,
      latitude: 32.06,
      longitude: 118.8,
      city: "南京",
      error: "network_error",
    }),
    null
  );

  // Snapshot sanitizer strips extra keys and rejects (0,0)
  const sanitized = sanitizeSolarLocationSnapshot({
    latitude: 31.234,
    longitude: 121.478,
    label: "上海",
    ip: "203.0.113.10",
    updated_at_ms: 1_760_000_000_000,
  });
  assert.ok(sanitized);
  assert.equal(sanitized.latitude, 31.23);
  assert.equal(sanitized.longitude, 121.48);
  assert.equal("ip" in (sanitized as unknown as Record<string, unknown>), false);
  assert.equal(sanitizeSolarLocationSnapshot({ latitude: 0, longitude: 0, label: "Null Island", updated_at_ms: 1 }), null);

  // Near-zero coordinates rounding to (0, 0) must be rejected without valid place fallback
  assert.equal(
    normalizeSolarLocation({
      ok: true,
      latitude: 0.001,
      longitude: 0.001,
      city: "",
      region: "",
      country: "",
      fetched_at_ms: 1_760_000_002_000,
    }),
    null
  );
  assert.equal(
    sanitizeSolarLocationSnapshot({
      latitude: 0.001,
      longitude: 0.001,
      label: "Near Zero",
      updated_at_ms: 1_760_000_002_000,
    }),
    null
  );
  // Near-zero coordinates with valid domestic city fall back cleanly to city lookup
  const nearZeroWithCity = normalizeSolarLocation({
    ok: true,
    latitude: 0.001,
    longitude: 0.001,
    city: "南京市",
    region: "江苏省",
    country: "中国",
    fetched_at_ms: 1_760_000_002_100,
  });
  assert.ok(nearZeroWithCity);
  assert.equal(nearZeroWithCity.latitude, 32.06);
  assert.equal(nearZeroWithCity.longitude, 118.8);

  // Embedded IPv6 addresses and intranet/unknown placeholders are stripped from labels and sources
  for (const dirtyToken of [
    "未知",
    "内网",
    "内网IP",
    "内网ip",
    "本机地址",
    "保留地址",
    "局域网",
    "南京 2001:db8::1",
    "南京2001:db8::1",
    "Tokyo [::1]",
    "上海 (fe80::1%eth0)",
    "host ::ffff:203.0.113.10",
  ]) {
    const cleaned = normalizeSolarLocation({
      ok: true,
      latitude: 32.06,
      longitude: 118.8,
      city: dirtyToken,
      region: "",
      country: "",
      source: dirtyToken,
      fetched_at_ms: 1_760_000_003_000,
    });
    assert.ok(cleaned);
    assert.equal(cleaned.label, "当前所在地", `dirty city should be filtered: ${dirtyToken}`);
    if (dirtyToken.includes(":")) {
      assert.equal(cleaned.source, undefined, `embedded IPv6 source should be filtered: ${dirtyToken}`);
    }
    const serialized = JSON.stringify(cleaned);
    assert.equal(serialized.includes("2001:db8"), false);
    assert.equal(serialized.includes("::1"), false);
    assert.equal(serialized.includes("fe80::1"), false);
    assert.equal(serialized.includes("203.0.113.10"), false);
  }
});

test("resolveEffectiveThemeSchedule honors toggle state and offline cached coordinates", () => {
  const manualSchedule = {
    light_start: "07:30",
    warm_dark_start: "19:00",
    midnight_start: "23:00",
  };
  const cachedLocation = {
    latitude: 32.06,
    longitude: 118.8,
    label: "江苏 · 南京",
    source: "ipwho.is",
    updated_at_ms: 1_760_000_000_000,
  };
  const winterDate = new Date("2026-12-08T04:00:00Z");

  // Enabled + cached location -> uses live solar calculation (even offline)
  const activeSolar = resolveEffectiveThemeSchedule(
    {
      theme_schedule: manualSchedule,
      theme_auto_solar: true,
      solar_location: cachedLocation,
    },
    winterDate,
    480
  );
  assert.equal(activeSolar.usingSolar, true);
  assert.equal(activeSolar.locationLabel, "江苏 · 南京");
  assert.ok(activeSolar.solarTimes);
  assert.equal(activeSolar.schedule.light_start, activeSolar.solarTimes.light_start);
  assert.equal(activeSolar.schedule.warm_dark_start, activeSolar.solarTimes.warm_dark_start);
  assert.equal(activeSolar.schedule.midnight_start, "21:00");

  // Toggle disabled -> falls back immediately to manual theme_schedule
  const disabledSolar = resolveEffectiveThemeSchedule(
    {
      theme_schedule: manualSchedule,
      theme_auto_solar: false,
      solar_location: cachedLocation,
    },
    winterDate,
    480
  );
  assert.equal(disabledSolar.usingSolar, false);
  assert.equal(disabledSolar.solarTimes, null);
  assert.equal(disabledSolar.locationLabel, null);
  assert.deepEqual(disabledSolar.schedule, manualSchedule);

  // Enabled without cached location -> falls back cleanly to theme_schedule
  const uncachedSolar = resolveEffectiveThemeSchedule(
    {
      theme_schedule: manualSchedule,
      theme_auto_solar: true,
      solar_location: null,
    },
    winterDate,
    480
  );
  assert.equal(uncachedSolar.usingSolar, false);
  assert.deepEqual(uncachedSolar.schedule, manualSchedule);
});
