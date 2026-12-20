#!/usr/bin/env python3
"""
جلب إعلانات منصة إحكام المنشورة وتقسيمها حسب المنطقة.
Fetch all published announcements from the Ehkaam platform and split them by region.

Source page : https://ehkaam.sa/published-ads   (Angular app, rendered in the browser)
Data source : https://services.ehkaam.sa/api/app/adsAppServices/adsList   (the public JSON
              API that the page itself calls, so no HTML parsing / headless browser is needed)

Output (public/data/):
  regions.json      manifest: last sync time, totals, regions with counts + cities, labels
  <region>.json     one file per region: {"fields": [...], "rows": [[...], ...]}
                    each row carries a hidden normalized "search_index" for Arabic search.
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone

import requests

API_URL = "https://services.ehkaam.sa/api/app/adsAppServices/adsList"
SOURCE_PAGE = "https://ehkaam.sa/published-ads"
PAGE_SIZE = 1000          # the API accepts up to 1000 rows per request
DELAY_SECONDS = 1.0       # polite pause between page requests
MAX_RETRIES = 5
TIMEOUT = 90
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "public", "data")

HEADERS = {
    "Accept": "application/json",
    "Accept-Language": "ar",
    "User-Agent": "Mozilla/5.0 (compatible; PublicAdsSearchHelper/1.0)",
    "Referer": SOURCE_PAGE,
    "Origin": "https://ehkaam.sa",
}

# Region name (as returned by the API) -> file slug. Unknown regions get region-N.
REGION_SLUGS = {
    "الرياض": "riyadh",
    "مكة المكرمة": "makkah",
    "المدينة المنورة": "madinah",
    "القصيم": "qassim",
    "المنطقة الشرقية": "eastern",
    "الشرقية": "eastern",
    "عسير": "asir",
    "تبوك": "tabuk",
    "حائل": "hail",
    "الحدود الشمالية": "northern-borders",
    "جازان": "jazan",
    "جيزان": "jazan",
    "نجران": "najran",
    "الباحة": "baha",
    "الجوف": "jouf",
}

# Labels taken from the platform's own Arabic localization (Enum:RealEstateType / RealEstateTypeEnum)
ESTATE_TYPES = {1: "سكني / تجاري", 2: "زراعي", 3: "داخل حدود الحرمين", 200: "أخرى"}
REQUEST_TYPES = {1: "طلب تملك جديد", 2: "طلب تعديل شكلي", 3: "طلب استكمال إجراءات حجة استحكام"}

OBJECTION_WINDOW_DAYS = 30
# endsAt = UTC hour when the objection window closes (stable between syncs, so git diffs stay
# small); the browser turns it into a live "days remaining" countdown.
FIELDS = ["id", "owner", "city", "area", "estateType", "requestType",
          "published", "ends", "endsAt", "lat", "lng", "search_index"]
_TIMESPAN = re.compile(r"^(?:(\d+)\.)?(\d+):(\d+):(\d+)")

log = logging.getLogger("fetch_ads")

# ---------------------------------------------------------------- Arabic normalization
_DIACRITICS = re.compile(r"[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]")  # tashkeel + tatweel
_ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
_LETTERS = str.maketrans({"أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ة": "ه", "ى": "ي", "ؤ": "و", "ئ": "ي"})
_SPACES = re.compile(r"\s+")


def normalize_ar(text: str) -> str:
    """Must stay identical to normalizeAr() in public/app.js."""
    text = _DIACRITICS.sub("", str(text or ""))
    text = text.translate(_LETTERS).translate(_ARABIC_DIGITS).lower()
    return _SPACES.sub(" ", text).strip()


# ---------------------------------------------------------------- fetching
def fetch_page(session: requests.Session, skip: int) -> dict:
    params = {"skipCount": skip, "maxResultCount": PAGE_SIZE, "sorting": "requestId"}
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            resp = session.get(API_URL, params=params, timeout=TIMEOUT)
            if resp.status_code == 429 or resp.status_code >= 500:
                raise requests.HTTPError(f"HTTP {resp.status_code}", response=resp)
            resp.raise_for_status()
            data = resp.json()
            if "items" not in data:
                raise ValueError(f"unexpected payload: {str(data)[:200]}")
            now = datetime.now(timezone.utc)
            for it in data["items"]:
                it["_fetched"] = now
            return data
        except (requests.RequestException, ValueError) as exc:
            if attempt == MAX_RETRIES:
                raise
            wait = DELAY_SECONDS * (2 ** attempt)
            log.warning("skip=%s attempt %s/%s failed (%s); retrying in %.0fs",
                        skip, attempt, MAX_RETRIES, exc, wait)
            time.sleep(wait)
    raise RuntimeError("unreachable")


def fetch_all() -> list[dict]:
    with requests.Session() as session:
        session.headers.update(HEADERS)
        first = fetch_page(session, 0)
        total = int(first.get("totalCount") or 0)
        items = list(first["items"])
        log.info("API reports %s announcements", total)
        skip = PAGE_SIZE
        while skip < total:
            time.sleep(DELAY_SECONDS)
            page = fetch_page(session, skip)
            if not page["items"]:
                break
            items.extend(page["items"])
            skip += PAGE_SIZE
            log.info("fetched %s / %s", len(items), total)

    unique = {it["requestId"]: it for it in items}  # pages can shift while new ads are added
    if total and len(unique) < total * 0.9:
        raise RuntimeError(f"only {len(unique)} of {total} records fetched; keeping previous data")
    return list(unique.values())


# ---------------------------------------------------------------- transform + write
def valid_coord(lat: float, lng: float) -> bool:
    # some records hold projected (UTM) coordinates or zeros; keep real lat/lng inside KSA only
    return bool(lat and lng and 15 <= lat <= 33 and 34 <= lng <= 56)


def ends_at(it: dict) -> str:
    """Absolute end of the objection window, from the API's relative remainingTime (d.hh:mm:ss)."""
    m = _TIMESPAN.match(it.get("remainingTime") or "")
    if m:
        d, h, mi, sec = (int(x or 0) for x in m.groups())
        delta = timedelta(days=d, hours=h, minutes=mi, seconds=sec)
    else:
        delta = timedelta(days=int(it.get("remainingDays") or 0))
    end = it["_fetched"] + delta + timedelta(minutes=30)       # round to the nearest hour
    return end.strftime("%Y-%m-%dT%H:00Z")


def to_row(it: dict) -> list:
    owner = (it.get("ownerName") or "").strip()
    city = (it.get("cityName") or "").strip()
    region = (it.get("regionName") or "").strip()
    lat, lng = it.get("latitude") or 0, it.get("longitude") or 0
    ok = valid_coord(lat, lng)
    return [
        it["requestId"],
        owner,
        city,
        round(float(it.get("area") or 0), 2),
        it.get("realEstateType") or 0,
        it.get("requestType") or 0,
        (it.get("publishingDate") or "")[:10],   # Hijri date, yyyy-mm-dd
        (it.get("adsEndDate") or "")[:10],
        ends_at(it),
        round(lat, 6) if ok else 0,
        round(lng, 6) if ok else 0,
        normalize_ar(f"{owner} {it['requestId']} {city} {region}"),
    ]


def dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def write_json(path: str, obj) -> None:
    """Compact JSON, but with one record per line in "rows" so git diffs stay readable and small."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        if isinstance(obj, dict) and "rows" in obj:
            head = {k: v for k, v in obj.items() if k != "rows"}
            fh.write(dumps(head)[:-1] + ',"rows":[\n')
            fh.write(",\n".join(dumps(r) for r in obj["rows"]))
            fh.write("\n]}\n")
        else:
            json.dump(obj, fh, ensure_ascii=False, indent=1)
            fh.write("\n")
    os.replace(tmp, path)


def build(items: list[dict]) -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    updated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    by_region: dict[str, list[dict]] = {}
    for it in items:
        by_region.setdefault((it.get("regionName") or "غير محدد").strip(), []).append(it)

    used_slugs, regions_meta = set(), []
    for n, (name, recs) in enumerate(sorted(by_region.items(), key=lambda kv: -len(kv[1])), 1):
        slug = REGION_SLUGS.get(name) or f"region-{n}"
        while slug in used_slugs:
            slug += "-x"
        used_slugs.add(slug)

        recs.sort(key=lambda x: (x.get("publishingDate") or "", x["requestId"]), reverse=True)
        rows = [to_row(r) for r in recs]
        write_json(os.path.join(OUT_DIR, f"{slug}.json"),
                   {"region": name, "fields": FIELDS, "rows": rows})

        cities: dict[str, int] = {}
        for r in rows:
            cities[r[2]] = cities.get(r[2], 0) + 1
        regions_meta.append({
            "slug": slug,
            "name": name,
            "file": f"{slug}.json",
            "count": len(rows),
            "active": sum(1 for it in recs if (it.get("remainingDays") or 0) > 0),
            "cities": [{"name": c, "count": k} for c, k in sorted(cities.items(), key=lambda kv: -kv[1])],
        })

    # remove files of regions that no longer exist
    for fname in os.listdir(OUT_DIR):
        if fname.endswith(".json") and fname != "regions.json" and fname[:-5] not in used_slugs:
            os.remove(os.path.join(OUT_DIR, fname))

    write_json(os.path.join(OUT_DIR, "regions.json"), {
        "updated": updated,
        "source": SOURCE_PAGE,
        "total": sum(r["count"] for r in regions_meta),
        "active": sum(r["active"] for r in regions_meta),
        "objectionWindowDays": OBJECTION_WINDOW_DAYS,
        "labels": {"estateType": ESTATE_TYPES, "requestType": REQUEST_TYPES},
        "regions": regions_meta,
    })
    log.info("wrote %s regions, %s records -> %s", len(regions_meta),
             sum(r["count"] for r in regions_meta), OUT_DIR)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        items = fetch_all()
    except Exception as exc:  # leave the previously committed data untouched
        log.error("fetch failed: %s", exc)
        return 1
    build(items)
    return 0


if __name__ == "__main__":
    sys.exit(main())
