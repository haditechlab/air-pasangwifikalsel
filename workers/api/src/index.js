export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Batasi origin yang diizinkan
    const allowedOrigins = new Set([
      "https://air.pasangwifikalsel.site",
      "https://pasangwifikalsel.site",
    ]);
    const origin = request.headers.get("Origin") || "";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigins.has(origin)
        ? origin
        : "https://air.pasangwifikalsel.site",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json; charset=utf-8",
      "Vary": "Origin",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "GET") {
      return new Response(
        JSON.stringify({ ok: false, message: "Method tidak diizinkan." }),
        { status: 405, headers: corsHeaders }
      );
    }

    if (url.pathname !== "/api/cek-fwa") {
      return new Response(
        JSON.stringify({ ok: false, message: "Endpoint tidak ditemukan." }),
        { status: 404, headers: corsHeaders }
      );
    }

    // 2. Validasi koordinat input
    const lat = Number.parseFloat(url.searchParams.get("lat") ?? "");
    const lng = Number.parseFloat(
      url.searchParams.get("lng") ?? url.searchParams.get("lon") ?? ""
    );

    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return new Response(
        JSON.stringify({ ok: false, message: "Koordinat tidak valid." }),
        { status: 400, headers: corsHeaders }
      );
    }

    // 3. Cache edge per ~110m (3 desimal) untuk mengurangi beban baca KV/R2
    const cacheUrl = new URL(url.origin + url.pathname);
    cacheUrl.searchParams.set("lat", lat.toFixed(3));
    cacheUrl.searchParams.set("lng", lng.toFixed(3));
    const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

    const cached = await caches.default.match(cacheKey);
    if (cached) {
      const h = new Headers(cached.headers);
      Object.entries(corsHeaders).forEach(([k, v]) => h.set(k, v));
      h.set("X-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers: h });
    }

    try {
      // 4. Ambil dataset privat dari KV (atau R2)
      const sites = await loadPrivateSites(env);
      if (!Array.isArray(sites) || sites.length === 0) {
        return new Response(
          JSON.stringify({
            ok: false,
            message: "Data cakupan belum tersedia. Perlu cek manual admin.",
          }),
          { status: 503, headers: corsHeaders }
        );
      }

      // 5. Hitung jarak terdekat ke BTS FWA di server
      let minDist = Infinity;
      let nearestRing1 = 650;
      let nearestRing2 = 1000;

      for (const s of sites) {
        if (!s || typeof s.lat !== "number" || typeof s.lon !== "number") {
          continue;
        }
        const d = haversineMeters(lat, lng, s.lat, s.lon);
        if (d < minDist) {
          minDist = d;
          nearestRing1 =
            typeof s.ring1_m === "number" && Number.isFinite(s.ring1_m)
              ? s.ring1_m
              : 650;
          nearestRing2 =
            typeof s.ring2_m === "number" && Number.isFinite(s.ring2_m)
              ? s.ring2_m
              : 1000;
        }
      }

      let covered = false;
      let ring = "Di Luar Radius Utama";
      let note =
        "Titik berada di luar radius utama; silakan verifikasi manual ke admin.";

      if (minDist <= nearestRing1) {
        covered = true;
        ring = "Ring 1 (≤ 650 m)";
        note =
          "Berada di area sinyal optimal. Konfirmasi ketersediaan slot via WhatsApp.";
      } else if (minDist <= nearestRing2) {
        covered = true;
        ring = "Ring 2 (≤ 1 km)";
        note =
          "Berada di area jangkauan lanjutan; disarankan verifikasi titik oleh tim lapangan.";
      }

      // Samarkan jarak ke kelipatan 100m agar sulit melakukan trilateration
      const distanceBucket = Number.isFinite(minDist)
        ? `~${Math.max(100, Math.round(minDist / 100) * 100)} m`
        : null;

      const payload = {
        ok: true,
        covered,
        ring,
        distance_bucket: distanceBucket,
        note,
      };

      const res = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          ...corsHeaders,
          "Cache-Control": "public, max-age=86400",
          "X-Cache": "MISS",
        },
      });

      ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
      return res;
    } catch {
      return new Response(
        JSON.stringify({
          ok: false,
          message: "Gagal memproses pengecekan otomatis.",
        }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};

async function loadPrivateSites(env) {
  // Prioritas 1: Cloudflare KV binding `FWA_KV` dengan key `sites_v1`
  if (env.FWA_KV) {
    const raw = await env.FWA_KV.get("sites_v1", { type: "json" });
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.sites)) return raw.sites;
  }

  // Prioritas 2: Cloudflare R2 private bucket binding `FWA_BUCKET`
  if (env.FWA_BUCKET) {
    const obj = await env.FWA_BUCKET.get("bts/sites.json");
    if (obj) {
      const parsed = await obj.json();
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.sites)) return parsed.sites;
    }
  }

  return [];
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
