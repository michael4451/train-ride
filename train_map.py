"""
Israel Train Map - animated train movement viewer.

Loads every rail_trips_*.json file next to this script (the output of
rail_trips_scraper.js), places the stations on a map of Israel, draws the
rail lines between them and animates every train as a small moving dot.

Run:   py train_map.py
       py train_map.py --update-rails   (re-download the real track geometry)

Trains follow the real track geometry from OpenStreetMap, stored in
rail_network.json (downloaded automatically on first run if missing).

Controls
  Play / Pause         start / stop the clock
  time slider          jump to any moment of the day
  speed                simulated minutes per real second
  mouse drag           pan the map
  mouse wheel          zoom
  hover                train / station info
  click a train        select it (route highlighted, timetable on the right)
"""

import bisect
import collections
import concurrent.futures
import datetime as dt
import glob
import heapq
import html
import json
import math
import os
import queue
import re
import sys
import urllib.request

try:
    from PySide6.QtCore import QElapsedTimer, QPointF, QRectF, Qt, QTimer
    from PySide6.QtGui import (QColor, QFont, QImage, QKeySequence, QLinearGradient, QPainter,
                               QPainterPath, QPen, QPixmap, QPolygonF, QRadialGradient, QShortcut)
    from PySide6.QtWidgets import (QApplication, QComboBox, QFileDialog, QHBoxLayout, QLabel,
                                   QMainWindow, QMessageBox, QPlainTextEdit, QPushButton, QSlider,
                                   QVBoxLayout, QWidget)
except ImportError:       # pragma: no cover - friendly message instead of a traceback
    msg = ("This app needs Qt for Python. Install it once with:\n\n"
           "    py -m pip install PySide6-Essentials")
    print(msg)
    try:
        import tkinter, tkinter.messagebox
        tkinter.Tk().withdraw()
        tkinter.messagebox.showerror("Israel Train Map", msg)
    except Exception:
        pass
    sys.exit(1)

APP_DIR = os.path.dirname(os.path.abspath(__file__))
TILE_DIR = os.path.join(APP_DIR, "tile_cache")
MAP_STYLES = {
    "Light": ("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
              "Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap contributors"),
    "Streets": ("https://tile.openstreetmap.org/{z}/{x}/{y}.png", "© OpenStreetMap contributors"),
}
TILE_SIZE = 256

# ---------------------------------------------------------------------------
# Station coordinates (Hebrew name as shown on rail.co.il -> English, lat, lon)
# ---------------------------------------------------------------------------
STATIONS = {
    "נהריה": ("Nahariya", 33.0047, 35.0989),
    "עכו": ("Akko", 32.9283, 35.0832),
    "קריית מוצקין": ("Kiryat Motzkin", 32.8335, 35.0790),
    "קריית חיים": ("Kiryat Haim", 32.8250, 35.0560),
    "חוצות המפרץ": ("Hutzot HaMifratz", 32.8094, 35.0546),
    "מרכזית המפרץ": ("Lev HaMifratz", 32.7940, 35.0370),
    "חיפה - מרכז השמונה": ("Haifa Center HaShmona", 32.8222, 34.9996),
    "חיפה - בת גלים": ("Haifa Bat Galim", 32.8306, 34.9822),
    "חיפה - חוף הכרמל": ("Haifa Hof HaCarmel", 32.7934, 34.9574),
    "עתלית": ("Atlit", 32.6926, 34.9417),
    "בנימינה": ("Binyamina", 32.5147, 34.9500),
    "קיסריה - פרדס חנה": ("Caesarea-Pardes Hanna", 32.4856, 34.9564),
    "חדרה - מערב": ("Hadera West", 32.4386, 34.8994),
    "נתניה": ("Netanya", 32.3197, 34.8694),
    "נתניה - ספיר": ("Netanya Sapir", 32.2780, 34.8640),
    "בית יהושע": ("Beit Yehoshua", 32.2626, 34.8605),
    "הרצליה": ("Herzliya", 32.1640, 34.8180),
    "תל אביב - האוניברסיטה - אקספו": ("Tel Aviv University", 32.1035, 34.8045),
    "תל אביב - האוניברסיטה": ("Tel Aviv University", 32.1035, 34.8045),
    "תל אביב - סבידור מרכז": ("Tel Aviv Savidor Center", 32.0838, 34.7980),
    "תל אביב - השלום": ("Tel Aviv HaShalom", 32.0737, 34.7934),
    "תל אביב - ההגנה": ("Tel Aviv HaHagana", 32.0541, 34.7843),
    "נמל התעופה בן גוריון (נתבג)": ("Ben Gurion Airport", 32.0003, 34.8705),
    "ירושלים - יצחק נבון": ("Jerusalem Yitzhak Navon", 31.7883, 35.2028),
    "ירושלים - מלחה": ("Jerusalem Malha", 31.7480, 35.1880),
    "ירושלים - גן החיות התנכי": ("Jerusalem Biblical Zoo", 31.7462, 35.1770),
    "בית שמש": ("Beit Shemesh", 31.7576, 34.9890),
    "מודיעין - מרכז": ("Modi'in Center", 31.9006, 35.0070),
    "פאתי מודיעין": ("Pa'ate Modi'in", 31.8941, 34.9612),
    "אשקלון": ("Ashkelon", 31.6773, 34.6058),
    "אשדוד - עד הלום - מטרופול": ("Ashdod Ad Halom", 31.7746, 34.6655),
    "אשדוד - עד הלום": ("Ashdod Ad Halom", 31.7746, 34.6655),
    "יבנה - מזרח": ("Yavne East", 31.8613, 34.7438),
    "יבנה - מערב": ("Yavne West", 31.8915, 34.7310),
    "רחובות": ("Rehovot", 31.9089, 34.8064),
    "באר יעקב": ("Be'er Ya'akov", 31.9323, 34.8286),
    "רמלה": ("Ramla", 31.9290, 34.8770),
    "לוד": ("Lod", 31.9478, 34.8752),
    "לוד - גני אביב": ("Lod Ganei Aviv", 31.9675, 34.8805),
    "כפר חבד": ("Kfar Habad", 31.9935, 34.8530),
    "באר שבע - מרכז": ("Be'er Sheva Center", 31.2430, 34.7983),
    "באר שבע - צפון - האוניברסיטה": ("Be'er Sheva North", 31.2620, 34.8090),
    "באר שבע - צפון": ("Be'er Sheva North", 31.2620, 34.8090),
    "אופקים": ("Ofakim", 31.3156, 34.6125),
    "נתיבות": ("Netivot", 31.4118, 34.5776),
    "שדרות": ("Sderot", 31.5160, 34.5900),
    "ראשון לציון - משה דיין": ("Rishon LeZion Moshe Dayan", 31.9480, 34.7720),
    "ראשון לציון - הראשונים": ("Rishon LeZion HaRishonim", 31.9480, 34.8030),
    "בת ים - הקוממיות": ("Bat Yam Komemiyut", 32.0001, 34.7600),
    "בת ים - אלי כהן - יוספטל": ("Bat Yam Yoseftal", 32.0119, 34.7650),
    "בת ים - יוספטל": ("Bat Yam Yoseftal", 32.0119, 34.7650),
    "חולון - וולפסון": ("Holon Wolfson", 32.0354, 34.7590),
    "צומת חולון": ("Holon Junction", 32.0373, 34.7756),
    "בני ברק": ("Bnei Brak", 32.1030, 34.8300),
    "פתח תקווה - קריית אריה": ("Petah Tikva Kiryat Arye", 32.1070, 34.8640),
    "פתח תקווה - סגולה": ("Petah Tikva Segula", 32.1080, 34.9010),
    "ראש העין - צפון": ("Rosh HaAyin North", 32.1070, 34.9620),
    "כפר סבא - נורדאו": ("Kfar Saba Nordau", 32.1676, 34.9175),
    "הוד השרון - סוקולוב": ("Hod HaSharon Sokolov", 32.1680, 34.9010),
    "רעננה - מערב": ("Ra'anana West", 32.1880, 34.8580),
    "רעננה - דרום": ("Ra'anana South", 32.1720, 34.8860),
    "מזכרת בתיה": ("Mazkeret Batya", 31.8500, 34.8400),
    "קריית מלאכי - יואב": ("Kiryat Malakhi-Yoav", 31.7469, 34.8225),
    "קריית גת": ("Kiryat Gat", 31.6040, 34.7770),
    "להבים - רהט": ("Lehavim-Rahat", 31.3700, 34.7980),
    "דימונה": ("Dimona", 31.0560, 35.0120),
    "יקנעם - כפר יהושע": ("Yokne'am-Kfar Yehoshua", 32.6800, 35.1600),
    "מגדל העמק - כפר ברוך": ("Migdal HaEmek-Kfar Baruch", 32.6450, 35.2390),
    "עפולה": ("Afula", 32.6050, 35.2930),
    "בית שאן": ("Beit She'an", 32.5000, 35.4930),
    "אחיהוד": ("Ahihud", 32.9110, 35.1700),
    "כרמיאל": ("Karmiel", 32.9190, 35.2960),
}

RAIL_FILE = os.path.join(APP_DIR, "rail_network.json")
OVERPASS_URL = "https://overpass-api.de/api/interpreter"
OVERPASS_QUERY = """[out:json][timeout:180];
(
 way["railway"="rail"](29.4,34.2,33.4,35.75);
 node["railway"~"^(station|halt)$"](29.4,34.2,33.4,35.75);
);
out body geom;"""

PALETTE = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#0ea5a5",
           "#d4148c", "#7a9c00", "#b8860b", "#1f77b4", "#9a6324", "#800000",
           "#2e8b57", "#6a5acd", "#c0392b", "#008080"]


def norm_name(s):
    s = (s or "").replace("–", "-").replace("—", "-")
    s = re.sub(r"[\"'״׳]", "", s)
    s = re.sub(r"\s*-\s*", " - ", s)
    return re.sub(r"\s+", " ", s).strip()


STATION_INDEX = {norm_name(k): v for k, v in STATIONS.items()}


def lookup_station(name):
    return STATION_INDEX.get(norm_name(name))


def project(lat, lon):
    """Web-Mercator world pixel coords at zoom 0 (0..256)."""
    x = (lon + 180.0) / 360.0 * TILE_SIZE
    lat_r = math.radians(lat)
    y = (1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * TILE_SIZE
    return x, y


def hav_km(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


def hhmm(s):
    m = re.match(r"^\s*(\d{1,2}):(\d{2})", s or "")
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


# ---------------------------------------------------------------------------
# Real track geometry (OpenStreetMap)
# ---------------------------------------------------------------------------
def download_rail_network(path=RAIL_FILE):
    """Download Israel's railway tracks + stations from OpenStreetMap (Overpass API)
    and save a compact rail_network.json. Takes ~1 minute."""
    import urllib.parse
    req = urllib.request.Request(OVERPASS_URL, data=urllib.parse.urlencode({"data": OVERPASS_QUERY}).encode(),
                                 headers={"User-Agent": "TrainMapViewer/1.0"})
    with urllib.request.urlopen(req, timeout=240) as r:
        raw = json.loads(r.read().decode("utf-8"))
    nodes, ways, stations = {}, [], []
    for e in raw["elements"]:
        t = e.get("tags", {})
        if e["type"] == "way":
            # main running lines only: no yards, sidings, industrial or museum tracks
            if t.get("service") not in (None, "crossover") or t.get("usage") in ("industrial", "military", "tourism"):
                continue
            ids = e.get("nodes", [])
            geom = e.get("geometry", [])
            if len(ids) != len(geom) or len(ids) < 2:
                continue
            for i, g in zip(ids, geom):
                nodes[str(i)] = [round(g["lat"], 6), round(g["lon"], 6)]
            ways.append(ids)
        elif e["type"] == "node" and t.get("station") not in ("funicular", "light_rail", "subway", "monorail"):
            name = t.get("name:he") or t.get("name")
            if name:
                stations.append([name, t.get("name:en", ""), round(e["lat"], 6), round(e["lon"], 6)])
    data = {"source": "© OpenStreetMap contributors (ODbL)", "fetched": dt.date.today().isoformat(),
            "nodes": nodes, "ways": ways, "stations": stations}
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
    return path


def station_match_key(s):
    s = norm_name(s)
    s = re.sub(r"\(.*?\)", "", s)                      # "(ע"ש ...)" honorifics
    s = re.sub(r"^(תחנת )?(הרכבת |רכבת )", "", s)
    return re.sub(r"[^\w]", "", s)


KX = 111.32 * math.cos(math.radians(31.6))   # km per degree of longitude (around Israel)
KY = 110.57                                  # km per degree of latitude


class RailGraph:
    """Track network as a graph of OSM nodes; finds the real path between two stations."""

    def __init__(self, data):
        self.ll = {}                     # node -> (lat, lon)
        self.adj = {}                    # node -> [(node, km)]
        for k, (lat, lon) in data["nodes"].items():
            self.ll[int(k)] = (lat, lon)
        for ids in data["ways"]:
            for a, b in zip(ids, ids[1:]):
                if a == b or a not in self.ll or b not in self.ll:
                    continue
                w = self._km(a, b)
                self.adj.setdefault(a, []).append((b, w))
                self.adj.setdefault(b, []).append((a, w))
        self.ways = data["ways"]
        self.osm_stations = data.get("stations", [])
        self.grid = {}
        for n, (lat, lon) in self.ll.items():
            if n in self.adj:
                self.grid.setdefault((int(lat * 100), int(lon * 100)), []).append(n)
        self.cache = {}

    @classmethod
    def load(cls, path=RAIL_FILE):
        try:
            with open(path, encoding="utf-8") as fh:
                return cls(json.load(fh))
        except (OSError, ValueError, KeyError):
            return None

    def _km(self, a, b):
        (la1, lo1), (la2, lo2) = self.ll[a], self.ll[b]
        return math.hypot((lo2 - lo1) * KX, (la2 - la1) * KY)

    def refine_station(self, he, lat, lon):
        """Precise station position from OSM, matched by name. A near-exact name match is
        trusted up to 30 km from the rough position; a looser match only within 6 km."""
        import difflib
        key = station_match_key(he)
        best, score = None, 0.0
        for name, _en, slat, slon in self.osm_stations:
            dist = math.hypot((slon - lon) * KX, (slat - lat) * KY)
            if dist > 30:
                continue
            r = difflib.SequenceMatcher(None, key, station_match_key(name)).ratio()
            if dist > 6 and r < 0.9:
                continue
            if r > score:
                best, score = (slat, slon), r
        return best if best and score >= 0.6 else (lat, lon)

    def snap(self, lat, lon, radius_km=0.2, max_km=1.0):
        """Add a station node at (lat, lon) linked to every track within radius_km (all the
        parallel platform tracks), or to the nearest track within max_km. Returns its id."""
        ci, cj = int(lat * 100), int(lon * 100)
        near = []
        for di in range(-1, 2):
            for dj in range(-1, 2):
                for n in self.grid.get((ci + di, cj + dj), ()):
                    nl, no = self.ll[n]
                    near.append((math.hypot((no - lon) * KX, (nl - lat) * KY), n))
        near = [x for x in near if x[0] <= max_km]
        if not near:
            return None
        near.sort()
        links = [x for x in near if x[0] <= radius_km] or near[:1]
        sid = -(len(self.ll) + 1)
        self.ll[sid] = (lat, lon)
        for d, n in links:
            self.adj.setdefault(sid, []).append((n, d))
            self.adj.setdefault(n, []).append((sid, d))
        self.cache.clear()
        return sid

    def path(self, a, b):
        """A* along the tracks; returns [(lat, lon)] or None."""
        if (a, b) in self.cache:
            return self.cache[(a, b)]
        res = None
        if a is not None and b is not None:
            tl, to = self.ll[b]
            h = lambda n: math.hypot((self.ll[n][1] - to) * KX, (self.ll[n][0] - tl) * KY)
            g, prev, pq = {a: 0.0}, {}, [(h(a), 0.0, a)]
            while pq:
                _, d, u = heapq.heappop(pq)
                if u == b:
                    nodes = [b]
                    while nodes[-1] != a:
                        nodes.append(prev[nodes[-1]])
                    res = [self.ll[n] for n in reversed(nodes)]
                    break
                if d > g.get(u, 1e18):
                    continue
                for v, w in self.adj.get(u, ()):
                    nd = d + w
                    if nd < g.get(v, 1e18):
                        g[v], prev[v] = nd, u
                        heapq.heappush(pq, (nd + h(v), nd, v))
        self.cache[(a, b)] = res
        return res

    def polylines(self, keep_nodes):
        """World (zoom-0) polylines of every track connected to the given nodes."""
        seen, stack = set(), [n for n in keep_nodes if n is not None]
        while stack:
            u = stack.pop()
            if u in seen:
                continue
            seen.add(u)
            stack.extend(v for v, _ in self.adj.get(u, ()) if v not in seen)
        out = []
        for ids in self.ways:
            if ids and ids[0] in seen and ids[0] in self.ll:
                out.append([project(*self.ll[n]) for n in ids if n in self.ll])
        return out


# ---------------------------------------------------------------------------
# Data model
# ---------------------------------------------------------------------------
class Network:
    def __init__(self, rail=None):
        self.rail = rail        # RailGraph or None (then straight lines are used)
        self.geoms = {}         # (a, b) -> (world points, cumulative lengths)
        self.track_lines = []   # world polylines of the whole connected track network
        self.base_date = None
        self.stations = {}      # key(norm hebrew) -> dict(he, en, lat, lon, wx, wy)
        self.trains = {}        # number -> dict(number, dest, color, stops=[(key, minute)])
        self.edges = set()      # frozenset({a, b}) after removing "express skip" edges
        self.routes = {}        # (a, b) -> [station keys]
        self.unknown = set()
        self.t_min = 0
        self.t_max = 1440

    # ---- loading ----
    def load(self, files):
        raw = []
        for f in files:
            with open(f, encoding="utf-8") as fh:
                d = json.load(fh)
            date = d.get("meta", {}).get("date") or "2000-01-01"
            raw.append((dt.date.fromisoformat(date), d.get("trips", [])))
        if not raw:
            return
        self.base_date = min(r[0] for r in raw)
        legs = {}
        for date, trips in raw:
            day_off = (date - self.base_date).days * 1440
            for trip in trips:
                for num, towards, stops in self._split_trip(trip):
                    stops = [(k, m + day_off) for k, m in stops]
                    entry = legs.setdefault(num, {"towards": towards, "stops": {}})
                    if towards and not entry["towards"]:
                        entry["towards"] = towards
                    for k, m in stops:
                        entry["stops"].setdefault(k, m)
        for num, e in legs.items():
            stops = sorted(e["stops"].items(), key=lambda kv: kv[1])
            if len(stops) < 2:
                continue
            dest = self._dest_name(e["towards"], stops[-1][0])
            self.trains[num] = {"number": num, "dest": dest, "stops": stops}
        dests = sorted({t["dest"] for t in self.trains.values()})
        for t in self.trains.values():
            t["color"] = PALETTE[dests.index(t["dest"]) % len(PALETTE)]
        self._build_graph()
        all_t = [m for t in self.trains.values() for _, m in t["stops"]]
        if all_t:
            self.t_min = (min(all_t) // 30) * 30
            self.t_max = (max(all_t) // 30 + 1) * 30

    def _station_key(self, he):
        key = norm_name(he)
        if key in self.stations:
            return key
        info = lookup_station(he)
        if not info:
            self.unknown.add(he)
            return None
        en, lat, lon = info
        node = None
        if self.rail:
            lat, lon = self.rail.refine_station(he, lat, lon)
            node = self.rail.snap(lat, lon)
        wx, wy = project(lat, lon)
        self.stations[key] = {"he": he, "en": en, "lat": lat, "lon": lon, "wx": wx, "wy": wy, "node": node}
        return key

    def _dest_name(self, towards, last_key):
        t = norm_name(towards)
        if t.startswith("ל"):
            info = lookup_station(t[1:])
            if info:
                return info[0]
            # partial match, e.g. "להרצליה"
            for k, v in STATION_INDEX.items():
                if k.startswith(t[1:]):
                    return v[0]
        return self.stations[last_key]["en"] if last_key in self.stations else "?"

    def _split_trip(self, trip):
        """Split one search result into per-train legs: [(number, towards, [(key, minute)])]."""
        rows = trip.get("stops", [])
        # unwrap midnight so times are monotonic
        times, prev, add = [], None, 0
        for r in rows:
            m = hhmm(r.get("time"))
            if m is None:
                times.append(None)
                continue
            if prev is not None and m + add < prev - 1:
                add += 1440
            times.append(m + add)
            prev = m + add
        # anchor: the boarding time printed on the card belongs to the search date
        dep = hhmm(trip.get("departure"))
        shift = 0
        if dep is not None:
            for r, m in zip(rows, times):
                if m is not None and r.get("train") and m % 1440 == dep:
                    shift = dep - m
                    break
        legs, cur_num, cur_towards, pending = [], None, "", []
        for r, m in zip(rows, times):
            if m is None:
                continue
            key = self._station_key(r.get("station"))
            num = (r.get("train") or "").strip()
            if not num:
                pending.append((key, m + shift))
                continue
            if num != cur_num:
                legs.append([num, r.get("towards", ""), []])
                cur_num = num
                if pending:      # stops before boarding belong to the first train
                    legs[-1][2].extend(pending)
                    pending = []
            legs[-1][2].append((key, m + shift))
        if pending:
            num = trip.get("trainNumber") or "?"
            if legs and legs[-1][0] == num:
                legs[-1][2].extend(pending)
            else:
                legs.append([num, "", pending])
        return [(n, tw, [(k, m) for k, m in st if k]) for n, tw, st in legs]

    # ---- rail graph ----
    def _dist(self, a, b):
        sa, sb = self.stations[a], self.stations[b]
        return hav_km((sa["lat"], sa["lon"]), (sb["lat"], sb["lon"]))

    def _build_graph(self):
        edges = set()
        for t in self.trains.values():
            for (a, _), (b, _) in zip(t["stops"], t["stops"][1:]):
                if a != b:
                    edges.add(frozenset((a, b)))
        # remove edges that are "express skips" over a chain of other edges
        for e in sorted(edges, key=lambda e: -self._dist(*tuple(e))):
            a, b = tuple(e)
            rest = edges - {e}
            d, _ = self._shortest(a, b, rest)
            if d is not None and d <= 1.25 * self._dist(a, b):
                edges = rest
        self.edges = edges
        self.routes = {}
        self.geoms = {}
        if self.rail:
            self.track_lines = self.rail.polylines([s["node"] for s in self.stations.values()])

    def _shortest(self, a, b, edges):
        adj = {}
        for e in edges:
            x, y = tuple(e)
            w = self._dist(x, y)
            adj.setdefault(x, []).append((y, w))
            adj.setdefault(y, []).append((x, w))
        best, prev, pq = {a: 0.0}, {}, [(0.0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                path = [b]
                while path[-1] != a:
                    path.append(prev[path[-1]])
                return d, path[::-1]
            if d > best.get(u, 1e18):
                continue
            for v, w in adj.get(u, []):
                nd = d + w
                if nd < best.get(v, 1e18):
                    best[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        return None, None

    def route(self, a, b):
        if (a, b) not in self.routes:
            _, path = self._shortest(a, b, self.edges)
            self.routes[(a, b)] = path or [a, b]
        return self.routes[(a, b)]

    def route_geom(self, a, b):
        """Polyline (world coords) a train follows from station a to b, with cumulative lengths.
        Uses the real tracks when available, otherwise straight lines between stations."""
        if (a, b) not in self.geoms:
            sa, sb = self.stations[a], self.stations[b]
            ll = self.rail.path(sa["node"], sb["node"]) if self.rail else None
            if ll:
                pts = [project(la, lo) for la, lo in ll]
            else:
                pts = [(self.stations[k]["wx"], self.stations[k]["wy"]) for k in self.route(a, b)]
            cum = [0.0]
            for p, q in zip(pts, pts[1:]):
                cum.append(cum[-1] + math.dist(p, q))
            self.geoms[(a, b)] = (pts, cum)
        return self.geoms[(a, b)]

    # ---- positions ----
    def train_position(self, train, t):
        """World (zoom-0) position of a train at minute t, or None if not running."""
        st = train["stops"]
        if t < st[0][1] or t > st[-1][1]:
            return None
        for (a, ta), (b, tb) in zip(st, st[1:]):
            if ta <= t <= tb:
                f = 0.0 if tb == ta else (t - ta) / (tb - ta)
                return along(*self.route_geom(a, b), f), (a, b, tb)
        return None

    def fmt_time(self, m, with_date=False):
        day, mm = divmod(int(round(m)), 1440)
        s = f"{mm // 60:02d}:{mm % 60:02d}"
        if with_date and self.base_date:
            s = (self.base_date + dt.timedelta(days=day)).strftime("%a %d %b %Y  ") + s
        return s


def along(pts, cum, f):
    """Point at fraction f of the way along a polyline (cum = cumulative lengths)."""
    total = cum[-1]
    if total == 0:
        return pts[0]
    target = f * total
    i = min(max(bisect.bisect_left(cum, target), 1), len(pts) - 1)
    L = cum[i] - cum[i - 1]
    g = 0.0 if L == 0 else (target - cum[i - 1]) / L
    p, q = pts[i - 1], pts[i]
    return p[0] + (q[0] - p[0]) * g, p[1] + (q[1] - p[1]) * g


# ---------------------------------------------------------------------------
# Map tiles (downloaded in background threads, cached on disk and in memory)
# ---------------------------------------------------------------------------
class TileLoader:
    MAX_IN_MEMORY = 900

    def __init__(self):
        self.pixmaps = collections.OrderedDict()   # (style, z, x, y) -> QPixmap  (LRU)
        self.pending = set()
        self.failed = set()
        self.done = queue.Queue()
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=8)
        os.makedirs(TILE_DIR, exist_ok=True)

    def cached(self, key):
        pm = self.pixmaps.get(key)
        if pm is not None:
            self.pixmaps.move_to_end(key)
        return pm

    def request(self, key):
        if key not in self.pixmaps and key not in self.pending and key not in self.failed:
            self.pending.add(key)
            self.pool.submit(self._fetch, key)

    def _fetch(self, key):
        style, z, x, y = key
        path = os.path.join(TILE_DIR, style, str(z), str(x), f"{y}.img")
        img = None
        try:
            if os.path.exists(path):
                with open(path, "rb") as fh:
                    data = fh.read()
            else:
                url = MAP_STYLES[style][0].format(z=z, x=x, y=y)
                req = urllib.request.Request(url, headers={"User-Agent": "TrainMapViewer/1.0"})
                with urllib.request.urlopen(req, timeout=10) as r:
                    data = r.read()
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb") as fh:
                    fh.write(data)
            img = QImage.fromData(data)          # decoded off the GUI thread
            if img.isNull():
                img = None
        except Exception:
            img = None
        self.done.put((key, img))

    def collect(self):
        """GUI thread: turn finished downloads into pixmaps. Returns True if any arrived."""
        got = False
        while True:
            try:
                key, img = self.done.get_nowait()
            except queue.Empty:
                break
            self.pending.discard(key)
            if img is None:
                self.failed.add(key)
                continue
            self.pixmaps[key] = QPixmap.fromImage(img)
            got = True
        while len(self.pixmaps) > self.MAX_IN_MEMORY:
            self.pixmaps.popitem(last=False)
        return got


# ---------------------------------------------------------------------------
# GUI (Qt: anti-aliased drawing, smooth zoom)
# ---------------------------------------------------------------------------
SPEEDS = [("1 min/s", 1), ("2 min/s", 2), ("5 min/s", 5), ("10 min/s", 10),
          ("20 min/s", 20), ("30 min/s", 30), ("1 hour/s", 60), ("2 hours/s", 120)]

# The map cannot be zoomed out or dragged beyond this box (lat/lon): Israel's rail area.
# Anything outside it is faded out.
ISRAEL_BOUNDS = (30.85, 34.15, 33.40, 35.80)   # south, west, north, east
FADE_PX = 70
MAX_ZOOM = 16.0
TILE_MAX_ZOOM = {"Light": 16, "Streets": 19}

MAJOR = {"Nahariya", "Haifa Center HaShmona", "Hadera West", "Netanya", "Tel Aviv HaShalom",
         "Ben Gurion Airport", "Jerusalem Yitzhak Navon", "Ashkelon", "Be'er Sheva Center", "Lod",
         "Ashdod Ad Halom", "Herzliya", "Rehovot", "Binyamina", "Akko", "Sderot", "Netivot", "Ofakim",
         "Modi'in Center", "Rishon LeZion Moshe Dayan"}


class LineSet:
    """World-coordinate polylines, pre-simplified per zoom level and culled by bounding box,
    so that drawing cost depends on what is visible, not on how detailed the data is."""

    def __init__(self, lines):
        self.lines = [list(l) for l in lines if len(l) >= 2]
        self.levels = {}

    def at(self, zoom):
        zb = max(0, int(zoom))
        if zb not in self.levels:
            tol = 0.7 / 2 ** zb                      # sub-pixel at this zoom level
            out = []
            for pts in self.lines:
                keep = [pts[0]]
                lx, ly = pts[0]
                for x, y in pts[1:-1]:
                    if abs(x - lx) + abs(y - ly) >= tol:
                        keep.append((x, y))
                        lx, ly = x, y
                keep.append(pts[-1])
                xs, ys = [q[0] for q in keep], [q[1] for q in keep]
                out.append(((min(xs), min(ys), max(xs), max(ys)),
                            QPolygonF([QPointF(x, y) for x, y in keep])))
            self.levels[zb] = out
        return self.levels[zb]

    def draw(self, p, zoom, view):
        vx0, vy0, vx1, vy1 = view
        for (x0, y0, x1, y1), poly in self.at(zoom):
            if x1 >= vx0 and x0 <= vx1 and y1 >= vy0 and y0 <= vy1:
                p.drawPolyline(poly)


class MapView(QWidget):
    """Draws tiles + rails + stations (cached layer) and the moving trains on top."""

    def __init__(self, app):
        super().__init__()
        self.app = app
        self.setMouseTracking(True)
        self.setMinimumSize(400, 300)
        self.setCursor(Qt.OpenHandCursor)
        s, w, n, e = ISRAEL_BOUNDS
        x0, y0 = project(n, w)
        x1, y1 = project(s, e)
        self.bounds = (x0, y0, x1, y1)          # world (zoom-0) box
        self.zoom = 8.0
        self.cx, self.cy = (x0 + x1) / 2, (y0 + y1) / 2
        self.zoom_target = None                 # smooth wheel zoom
        self.zoom_anchor = None                 # (screen x, y, world x, y)
        self.drag = None
        self.mouse = None
        self.fitted = False
        self.layer = None                       # cached static layer (QPixmap)
        self.layer_key = None
        self.dirty = True
        self.tiles_complete = True
        self.positions = {}
        self.rebuild_paths()
        self.f_label = QFont("Segoe UI", 8)
        self.f_label_b = QFont("Segoe UI", 9)
        self.f_tip = QFont("Segoe UI", 9)
        self.f_clock = QFont("Segoe UI", 20, QFont.Bold)
        self.f_attr = QFont("Segoe UI", 7)

    # ---- geometry ----
    def rebuild_paths(self):
        net = self.app.net
        self.net_lines = LineSet(net.track_lines)
        self.used_lines = LineSet(net.route_geom(*tuple(e))[0] for e in net.edges)
        self.sel_lines = None
        self.label_cache = {}
        self.dirty = True

    def set_selected_path(self, train):
        if train:
            pts = []
            for (a, _), (b, _) in zip(train["stops"], train["stops"][1:]):
                pts.extend(self.app.net.route_geom(a, b)[0])
            self.sel_lines = LineSet([pts])
        else:
            self.sel_lines = None
        self.dirty = True

    def scale(self):
        return 2.0 ** self.zoom

    def to_screen(self, wx, wy):
        s = self.scale()
        return (wx - self.cx) * s + self.width() / 2, (wy - self.cy) * s + self.height() / 2

    def to_world(self, x, y):
        s = self.scale()
        return (x - self.width() / 2) / s + self.cx, (y - self.height() / 2) / s + self.cy

    def min_zoom(self):
        """Can't zoom out further than 'all of Israel fills the window'."""
        x0, y0, x1, y1 = self.bounds
        w, h = max(self.width(), 100), max(self.height(), 100)
        return math.log2(min(w / (x1 - x0), h / (y1 - y0)))

    def clamp(self):
        self.zoom = max(self.min_zoom(), min(MAX_ZOOM, self.zoom))
        x0, y0, x1, y1 = self.bounds
        s = self.scale()
        hw, hh = self.width() / 2 / s, self.height() / 2 / s
        # keep the visible area inside the Israel box (or centred on it if the box is smaller)
        self.cx = (x0 + x1) / 2 if x1 - x0 <= 2 * hw else min(max(self.cx, x0 + hw), x1 - hw)
        self.cy = (y0 + y1) / 2 if y1 - y0 <= 2 * hh else min(max(self.cy, y0 + hh), y1 - hh)

    def fit_view(self):
        st = list(self.app.net.stations.values())
        if st:
            xs, ys = [s["wx"] for s in st], [s["wy"] for s in st]
        else:
            x0, y0, x1, y1 = self.bounds
            xs, ys = [x0, x1], [y0, y1]
        w, h = max(self.width(), 100), max(self.height(), 100)
        span_x, span_y = max(max(xs) - min(xs), 1e-6), max(max(ys) - min(ys), 1e-6)
        self.zoom = math.log2(min(w * 0.9 / span_x, h * 0.9 / span_y))
        self.cx, self.cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
        self.zoom_target = None
        self.clamp()
        self.dirty = True
        self.update()

    def zoom_to(self, target, sx, sy):
        """Start a smooth zoom towards `target`, keeping the point under (sx, sy) fixed."""
        self.zoom_target = max(self.min_zoom(), min(MAX_ZOOM, target))
        self.zoom_anchor = (sx, sy, *self.to_world(sx, sy))
        self.fitted = True

    def animate(self):
        """Advance the smooth zoom. Returns True if the view changed."""
        if self.zoom_target is None:
            return False
        diff = self.zoom_target - self.zoom
        if abs(diff) < 0.002:
            self.zoom = self.zoom_target
            self.zoom_target = None
        else:
            self.zoom += diff * 0.28
        sx, sy, wx, wy = self.zoom_anchor
        s = self.scale()
        self.cx = wx - (sx - self.width() / 2) / s
        self.cy = wy - (sy - self.height() / 2) / s
        self.clamp()
        self.dirty = True
        return True

    # ---- events ----
    def resizeEvent(self, e):
        if not self.fitted:
            self.fit_view()
        else:
            self.clamp()
        self.dirty = True

    def wheelEvent(self, e):
        steps = e.angleDelta().y() / 120.0
        if steps:
            base = self.zoom_target if self.zoom_target is not None else self.zoom
            p = e.position()
            self.zoom_to(base + steps * 0.5, p.x(), p.y())

    def mousePressEvent(self, e):
        if e.button() == Qt.LeftButton:
            p = e.position()
            self.drag = (p.x(), p.y(), self.cx, self.cy, False)

    def mouseMoveEvent(self, e):
        p = e.position()
        self.mouse = (p.x(), p.y())
        if self.drag:
            x0, y0, cx, cy, moved = self.drag
            if moved or abs(p.x() - x0) + abs(p.y() - y0) > 3:
                if not moved:
                    self.setCursor(Qt.ClosedHandCursor)
                self.drag = (x0, y0, cx, cy, True)
                self.fitted = True
                self.zoom_target = None
                s = self.scale()
                self.cx, self.cy = cx - (p.x() - x0) / s, cy - (p.y() - y0) / s
                self.clamp()
                self.dirty = True
        self.update()

    def mouseReleaseEvent(self, e):
        if e.button() != Qt.LeftButton or not self.drag:
            return
        moved = self.drag[4]
        self.drag = None
        self.setCursor(Qt.OpenHandCursor)
        if not moved:
            p = e.position()
            self.app.select_train(self.train_at(p.x(), p.y()))

    def mouseDoubleClickEvent(self, e):
        p = e.position()
        self.zoom_to((self.zoom_target or self.zoom) + 1, p.x(), p.y())

    def leaveEvent(self, e):
        self.mouse = None
        self.update()

    # ---- painting ----
    def paintEvent(self, e):
        key = (self.width(), self.height(), self.devicePixelRatioF())
        if self.dirty or self.layer is None or self.layer_key != key:
            self.render_layer()
            self.layer_key = key
            self.dirty = False
        p = QPainter(self)
        p.drawPixmap(0, 0, self.layer)
        p.setRenderHint(QPainter.Antialiasing)
        self.draw_trains(p)
        self.draw_hud(p)
        self.draw_tooltip(p)
        p.end()

    def render_layer(self):
        dpr = self.devicePixelRatioF()
        w, h = self.width(), self.height()
        pm = QPixmap(max(1, int(w * dpr)), max(1, int(h * dpr)))
        pm.setDevicePixelRatio(dpr)
        pm.fill(QColor("#dfe3e6"))
        p = QPainter(pm)
        p.setRenderHint(QPainter.SmoothPixmapTransform)
        self.draw_tiles(p, dpr)
        self.draw_fade(p)
        p.setRenderHint(QPainter.Antialiasing)
        self.draw_rails(p)
        self.draw_stations(p)
        p.end()
        self.layer = pm

    def draw_tiles(self, p, dpr):
        style = self.app.style
        tz = int(round(self.zoom + math.log2(dpr) - 0.15))
        tz = max(0, min(TILE_MAX_ZOOM.get(style, 18), tz))
        n = 2 ** tz
        tile_world = TILE_SIZE / n                       # world units per tile
        s = self.scale()
        x0, y0 = self.to_world(0, 0)
        x1, y1 = self.to_world(self.width(), self.height())
        tiles = self.app.tiles
        complete = True
        for ty in range(max(0, int(y0 // tile_world)), min(n - 1, int(y1 // tile_world)) + 1):
            for tx in range(int(x0 // tile_world), int(x1 // tile_world) + 1):
                sx, sy = self.to_screen(tx * tile_world, ty * tile_world)
                # snap tile edges to whole device pixels so no seams appear between tiles
                l, t = math.floor(sx * dpr) / dpr, math.floor(sy * dpr) / dpr
                r = math.floor((sx + tile_world * s) * dpr) / dpr
                b = math.floor((sy + tile_world * s) * dpr) / dpr
                target = QRectF(l, t, r - l, b - t)
                key = (style, tz, tx % n, ty)
                pm = tiles.cached(key)
                if pm is not None:
                    p.drawPixmap(target, pm, QRectF(0, 0, pm.width(), pm.height()))
                    continue
                complete = False
                tiles.request(key)
                # meanwhile, show a blurry piece of an already-loaded parent tile
                for up in range(1, 6):
                    if tz - up < 0:
                        break
                    k = 2 ** up
                    parent = tiles.cached((style, tz - up, (tx % n) // k, ty // k))
                    if parent is not None:
                        sub = parent.width() / k
                        src = QRectF(((tx % n) % k) * sub, (ty % k) * sub, sub, sub)
                        p.drawPixmap(target, parent, src)
                        break
        self.tiles_complete = complete

    def draw_fade(self, p):
        """Fade out everything outside the Israel box, with a soft edge."""
        bx0, by0, bx1, by1 = self.bounds
        l, t = self.to_screen(bx0, by0)
        r, b = self.to_screen(bx1, by1)
        w, h = self.width(), self.height()
        F = FADE_PX
        solid = QColor(223, 227, 230, 235)
        clear = QColor(223, 227, 230, 0)
        p.setPen(Qt.NoPen)
        p.setBrush(solid)
        for rect in (QRectF(0, 0, w, t - F), QRectF(0, b + F, w, h - b - F),
                     QRectF(0, t - F, l - F, b - t + 2 * F), QRectF(r + F, t - F, w - r - F, b - t + 2 * F)):
            if rect.width() > 0 and rect.height() > 0:
                p.drawRect(rect)
        for (x0, y0, x1, y1), (g0, g1) in (
                ((l, t - F, r, t), ((0, t), (0, t - F))),
                ((l, b, r, b + F), ((0, b), (0, b + F))),
                ((l - F, t, l, b), ((l, 0), (l - F, 0))),
                ((r, t, r + F, b), ((r, 0), (r + F, 0)))):
            if x1 <= 0 or y1 <= 0 or x0 >= w or y0 >= h:
                continue
            g = QLinearGradient(QPointF(*g0), QPointF(*g1))
            g.setColorAt(0, clear)
            g.setColorAt(1, solid)
            p.setBrush(g)
            p.drawRect(QRectF(x0, y0, x1 - x0, y1 - y0))
        for cx, cy, x0, y0 in ((l, t, l - F, t - F), (r, t, r, t - F), (l, b, l - F, b), (r, b, r, b)):
            if x0 + F <= 0 or y0 + F <= 0 or x0 >= w or y0 >= h:
                continue
            g = QRadialGradient(QPointF(cx, cy), F)
            g.setColorAt(0, clear)
            g.setColorAt(1, solid)
            p.setBrush(g)
            p.drawRect(QRectF(x0, y0, F, F))

    def world_transform(self, p):
        s = self.scale()
        p.translate(self.width() / 2, self.height() / 2)
        p.scale(s, s)
        p.translate(-self.cx, -self.cy)

    def draw_rails(self, p):
        p.save()
        self.world_transform(p)
        x0, y0 = self.to_world(-10, -10)
        x1, y1 = self.to_world(self.width() + 10, self.height() + 10)
        view = (x0, y0, x1, y1)
        z = self.zoom

        def pen(color, width, round_=True):
            q = QPen(QColor(color), width)
            q.setCosmetic(True)                 # width in screen pixels, whatever the zoom
            if round_:
                q.setCapStyle(Qt.RoundCap)
                q.setJoinStyle(Qt.MiterJoin)     # same look on smooth curves, ~3x faster than round
            return q

        p.setBrush(Qt.NoBrush)
        p.setPen(pen("#a3abb3", 1.1, round_=False))
        self.net_lines.draw(p, z, view)
        p.setPen(pen("#ffffff", 6.5))
        self.used_lines.draw(p, z, view)
        p.setPen(pen("#4f5a66", 3.0))
        self.used_lines.draw(p, z, view)
        tr = self.app.net.trains.get(self.app.selected)
        if self.sel_lines is not None and tr:
            p.setPen(pen(tr["color"], 5.0))
            self.sel_lines.draw(p, z, view)
        p.restore()

    def draw_stations(self, p):
        z = self.zoom
        r = 3.6 if z < 9.5 else 4.6
        p.setPen(QPen(QColor("#2b2f33"), 1.8))
        p.setBrush(QColor("white"))
        w, h = self.width(), self.height()
        labels = []
        for st in self.app.net.stations.values():
            x, y = self.to_screen(st["wx"], st["wy"])
            if -20 < x < w + 20 and -20 < y < h + 20:
                p.drawEllipse(QPointF(x, y), r, r)
                if z >= 10 or (z >= 9 and st["en"] in MAJOR):
                    labels.append((x, y, st["en"]))
        big = z >= 11
        placed = []
        labels.sort(key=lambda l: l[2] not in MAJOR)       # major stations get their label first
        for x, y, text in labels:
            pm = self.label_pixmap(text, big)
            dpr = pm.devicePixelRatio()
            rect = QRectF(x + r + 1, y - pm.height() / dpr / 2, pm.width() / dpr, pm.height() / dpr)
            if any(rect.intersects(o) for o in placed):      # skip overlapping labels
                continue
            placed.append(rect.adjusted(-2, -1, 2, 1))
            p.drawPixmap(rect.topLeft(), pm)

    def label_pixmap(self, text, big):
        """Station name with a white halo, rendered once and reused."""
        dpr = self.devicePixelRatioF()
        key = (text, big, dpr)
        pm = self.label_cache.get(key)
        if pm is None:
            font = self.f_label_b if big else self.f_label
            path = QPainterPath()
            path.addText(0, 0, font, text)
            br = path.boundingRect().adjusted(-3, -3, 3, 3)
            pm = QPixmap(int(br.width() * dpr) + 2, int(br.height() * dpr) + 2)
            pm.setDevicePixelRatio(dpr)
            pm.fill(Qt.transparent)
            q = QPainter(pm)
            q.setRenderHint(QPainter.Antialiasing)
            q.translate(-br.left(), -br.top())
            halo = QPen(QColor(255, 255, 255, 230), 3.2)
            halo.setJoinStyle(Qt.RoundJoin)
            q.strokePath(path, halo)
            q.fillPath(path, QColor("#1f2933"))
            q.end()
            self.label_cache[key] = pm
        return pm

    def draw_trains(self, p):
        app = self.app
        net = app.net
        positions = {}
        r = 5.2 if self.zoom < 10 else 6.2
        white = QPen(QColor("white"), 1.8)
        sel_item = None
        for num, tr in net.trains.items():
            res = net.train_position(tr, app.t)
            if not res:
                continue
            (wx, wy), seg = res
            x, y = self.to_screen(wx, wy)
            positions[num] = (x, y, seg)
            if num == app.selected:
                sel_item = (x, y, tr)
                continue
            p.setPen(white)
            p.setBrush(QColor(tr["color"]))
            p.drawEllipse(QPointF(x, y), r, r)
        if sel_item:                                   # selected train on top, bigger, with a ring
            x, y, tr = sel_item
            p.setPen(Qt.NoPen)
            p.setBrush(QColor(0, 0, 0, 50))
            p.drawEllipse(QPointF(x, y), r + 7, r + 7)
            p.setPen(QPen(QColor("#111"), 2.2))
            p.setBrush(QColor(tr["color"]))
            p.drawEllipse(QPointF(x, y), r + 2.5, r + 2.5)
        self.positions = positions
        self.app.update_panel()

    def draw_hud(self, p):
        net = self.app.net
        text = net.fmt_time(self.app.t)
        p.setFont(self.f_clock)
        fm = p.fontMetrics()
        rect = QRectF(12, 10, fm.horizontalAdvance(text) + 24, fm.height() + 10)
        p.setPen(Qt.NoPen)
        p.setBrush(QColor(255, 255, 255, 200))
        p.drawRoundedRect(rect, 8, 8)
        p.setPen(QColor("#1d2a36"))
        p.drawText(rect, Qt.AlignCenter, text)
        attr = MAP_STYLES[self.app.style][1]
        if net.track_lines:
            attr += "   |   Rail tracks © OpenStreetMap contributors"
        p.setFont(self.f_attr)
        fm = p.fontMetrics()
        aw = fm.horizontalAdvance(attr) + 10
        r = QRectF(self.width() - aw, self.height() - fm.height() - 2, aw, fm.height() + 2)
        p.setPen(Qt.NoPen)
        p.setBrush(QColor(255, 255, 255, 170))
        p.drawRect(r)
        p.setPen(QColor("#555"))
        p.drawText(r, Qt.AlignCenter, attr)

    def draw_tooltip(self, p):
        if not self.mouse or (self.drag and self.drag[4]):
            return
        mx, my = self.mouse
        net = self.app.net
        text = None
        num = self.train_at(mx, my)
        if num:
            tr = net.trains[num]
            a, b, tb = self.positions[num][2]
            text = (f"Train {num}  →  {tr['dest']}\n"
                    f"{net.stations[a]['en']}  →  {net.stations[b]['en']}  ({net.fmt_time(tb)})")
        else:
            for st in net.stations.values():
                x, y = self.to_screen(st["wx"], st["wy"])
                if (x - mx) ** 2 + (y - my) ** 2 < 64:
                    text = f"{st['en']}\n{st['he']}"
                    break
        if not text:
            return
        p.setFont(self.f_tip)
        fm = p.fontMetrics()
        lines = text.split("\n")
        tw = max(fm.horizontalAdvance(l) for l in lines) + 16
        th = fm.height() * len(lines) + 10
        x, y = mx + 16, my + 16
        x = min(x, self.width() - tw - 4)
        y = min(y, self.height() - th - 4)
        rect = QRectF(x, y, tw, th)
        p.setPen(QPen(QColor(0, 0, 0, 60), 1))
        p.setBrush(QColor(255, 255, 250, 245))
        p.drawRoundedRect(rect, 6, 6)
        p.setPen(QColor("#1d2a36"))
        p.drawText(rect.adjusted(8, 5, -8, -5), Qt.AlignLeft | Qt.AlignTop, text)

    def train_at(self, mx, my):
        best, bd = None, 110
        for num, (x, y, _) in self.positions.items():
            d = (x - mx) ** 2 + (y - my) ** 2
            if d < bd:
                best, bd = num, d
        return best


class MainWindow(QMainWindow):
    def __init__(self, files):
        super().__init__()
        self.setWindowTitle("Israel Train Map")
        self.resize(1300, 860)
        self.rail = RailGraph.load()
        self.rail_job = None
        self.net = Network(self.rail)
        self.files = list(files)
        self.playing = False
        self.t = 0.0
        self.speed = 10
        self.selected = None
        self.style = "Light"
        self.tiles = TileLoader()
        self.clock = QElapsedTimer()
        self.clock.start()
        self.last_ms = None
        self.last_panel = (None, None)
        self._build_ui()
        self.load_data()
        if self.rail is None:
            self.fetch_rails()
        self.timer = QTimer(self)
        self.timer.setTimerType(Qt.PreciseTimer)
        self.timer.timeout.connect(self.tick)
        self.timer.start(16)                       # ~60 fps, but only repaints when needed

    # ---- UI ----
    def _build_ui(self):
        top = QWidget()
        tl = QHBoxLayout(top)
        tl.setContentsMargins(8, 6, 8, 6)
        self.play_btn = QPushButton("▶  Play")
        self.play_btn.setFixedWidth(96)
        self.play_btn.clicked.connect(self.toggle_play)
        rewind = QPushButton("⏮")
        rewind.setFixedWidth(36)
        rewind.setToolTip("Back to the start")
        rewind.clicked.connect(lambda: self.set_time(self.net.t_min))
        self.slider = QSlider(Qt.Horizontal)
        self.slider.valueChanged.connect(lambda v: self.set_time(v / 10.0, from_slider=True))
        self.clock_lbl = QLabel("--:--")
        self.clock_lbl.setFont(QFont("Segoe UI", 14, QFont.Bold))
        self.clock_lbl.setFixedWidth(70)
        self.clock_lbl.setAlignment(Qt.AlignCenter)
        self.speed_box = QComboBox()
        self.speed_box.addItems([s[0] for s in SPEEDS])
        self.speed_box.setCurrentIndex(3)
        self.speed_box.currentIndexChanged.connect(lambda i: setattr(self, "speed", SPEEDS[i][1]))
        self.style_box = QComboBox()
        self.style_box.addItems(list(MAP_STYLES))
        self.style_box.currentTextChanged.connect(self.change_style)
        open_btn = QPushButton("Open data…")
        open_btn.clicked.connect(self.open_files)
        fit_btn = QPushButton("Fit")
        fit_btn.setFixedWidth(44)
        fit_btn.clicked.connect(lambda: self.map.fit_view())
        for wdg in (self.play_btn, rewind):
            tl.addWidget(wdg)
        tl.addWidget(self.slider, 1)
        tl.addWidget(self.clock_lbl)
        tl.addWidget(QLabel("Speed"))
        tl.addWidget(self.speed_box)
        tl.addWidget(QLabel("Map"))
        tl.addWidget(self.style_box)
        tl.addWidget(open_btn)
        tl.addWidget(fit_btn)

        side = QWidget()
        side.setFixedWidth(300)
        sl = QVBoxLayout(side)
        sl.setContentsMargins(10, 8, 10, 8)
        bold = QFont("Segoe UI", 10, QFont.Bold)
        self.date_lbl = QLabel()
        self.date_lbl.setFont(bold)
        self.count_lbl = QLabel()
        h1 = QLabel("Destinations")
        h1.setFont(bold)
        self.legend = QLabel()
        self.legend.setTextFormat(Qt.RichText)
        self.legend.setStyleSheet("background: white; color: #222; padding: 6px; border-radius: 4px;")
        h2 = QLabel("Selected train  (click a dot)")
        h2.setFont(bold)
        self.info = QPlainTextEdit()
        self.info.setReadOnly(True)
        self.info.setFont(QFont("Consolas", 9))
        for wdg in (self.date_lbl, self.count_lbl):
            sl.addWidget(wdg)
        sl.addSpacing(8)
        sl.addWidget(h1)
        sl.addWidget(self.legend)
        sl.addSpacing(8)
        sl.addWidget(h2)
        sl.addWidget(self.info, 1)

        self.map = MapView(self)
        body = QWidget()
        bl = QHBoxLayout(body)
        bl.setContentsMargins(0, 0, 0, 0)
        bl.setSpacing(0)
        bl.addWidget(self.map, 1)
        bl.addWidget(side)

        central = QWidget()
        cl = QVBoxLayout(central)
        cl.setContentsMargins(0, 0, 0, 0)
        cl.setSpacing(0)
        cl.addWidget(top)
        cl.addWidget(body, 1)
        self.setCentralWidget(central)
        QShortcut(QKeySequence(Qt.Key_Space), self, self.toggle_play)

    def fetch_rails(self):
        """First run: download the real track geometry in the background."""
        self.rail_job = concurrent.futures.ThreadPoolExecutor(max_workers=1).submit(download_rail_network)
        self.setWindowTitle("Israel Train Map  —  downloading real rail tracks from OpenStreetMap…")

    def check_rail_job(self):
        if self.rail_job and self.rail_job.done():
            job, self.rail_job = self.rail_job, None
            self.setWindowTitle("Israel Train Map")
            if job.exception() is None:
                self.rail = RailGraph.load()
                self.load_data()
            else:
                QMessageBox.warning(self, "Rail tracks", "Could not download rail tracks from OpenStreetMap; "
                                    "stations are joined by straight lines.\n\n" + str(job.exception()))

    def load_data(self):
        self.net = Network(self.rail)
        try:
            self.net.load(self.files)
        except Exception as ex:
            QMessageBox.critical(self, "Could not load data", str(ex))
        n = self.net
        self.selected = None
        self.slider.blockSignals(True)
        self.slider.setRange(int(n.t_min * 10), int(n.t_max * 10))
        self.slider.blockSignals(False)
        self.map.rebuild_paths()
        self.set_time(n.t_min)
        self.draw_legend()
        if n.unknown:
            QMessageBox.warning(self, "Unknown stations",
                                "No coordinates for these stations (skipped):\n\n" + "\n".join(sorted(n.unknown)) +
                                "\n\nAdd them to the STATIONS table in train_map.py.")
        if not n.trains:
            self.info.setPlainText("No trains loaded.\n\nPut rail_trips_*.json files next to train_map.py\n"
                                   "or use 'Open data…'.")
        else:
            self.info.setPlainText(f"{len(n.trains)} trains, {len(n.stations)} stations\n"
                                   f"from {len(self.files)} file(s).\n\nClick a train dot to see its timetable.")

    def change_style(self, name):
        self.style = name
        self.map.dirty = True
        self.map.update()

    def open_files(self):
        fs, _ = QFileDialog.getOpenFileNames(self, "Choose rail_trips JSON files", APP_DIR,
                                             "JSON (*.json);;All files (*.*)")
        if fs:
            self.files = fs
            self.load_data()
            self.map.fit_view()

    def draw_legend(self):
        dests = {}
        for t in self.net.trains.values():
            dests.setdefault(t["dest"], [t["color"], 0])[1] += 1
        rows = [f'<span style="color:{c}; font-size:13px;">●</span>&nbsp; to {html.escape(name)} '
                f'<span style="color:#777;">({cnt})</span>'
                for name, (c, cnt) in sorted(dests.items())]
        self.legend.setText("<br>".join(rows) or "—")

    # ---- time ----
    def toggle_play(self):
        self.playing = not self.playing
        if self.playing and self.t >= self.net.t_max:
            self.t = self.net.t_min
        self.play_btn.setText("⏸  Pause" if self.playing else "▶  Play")
        self.last_ms = None

    def set_time(self, t, from_slider=False):
        self.t = max(self.net.t_min, min(self.net.t_max, t))
        if not from_slider:
            self.slider.blockSignals(True)
            self.slider.setValue(int(round(self.t * 10)))
            self.slider.blockSignals(False)
        self.update_panel()
        self.map.update()

    def update_panel(self):
        minute = int(self.t)
        running = len(self.map.positions)
        if (minute, running) != self.last_panel:        # only touch the labels when they change
            self.last_panel = (minute, running)
            self.clock_lbl.setText(self.net.fmt_time(self.t))
            self.date_lbl.setText(self.net.fmt_time(self.t, with_date=True))
            self.count_lbl.setText(f"Trains running now: {running}   (total {len(self.net.trains)})")

    def tick(self):
        need = False
        now = self.clock.elapsed()
        if self.playing:
            if self.last_ms is not None:
                t = self.t + (now - self.last_ms) / 1000.0 * self.speed
                if t >= self.net.t_max:
                    t = self.net.t_max
                    self.toggle_play()
                self.set_time(t)
            self.last_ms = now
            need = True
        self.check_rail_job()
        if self.tiles.collect():
            self.map.dirty = True
            need = True
        if self.map.animate():
            need = True
        if need:
            self.map.update()

    def select_train(self, num):
        self.selected = num
        tr = self.net.trains.get(num)
        self.map.set_selected_path(tr)
        if tr:
            lines = [f"Train {num}", f"to {tr['dest']}", ""]
            lines += [f"{self.net.fmt_time(m)}  {self.net.stations[k]['en']}" for k, m in tr["stops"]]
            self.info.setPlainText("\n".join(lines))
        self.map.update()


def main():
    if "--update-rails" in sys.argv:
        print("Downloading rail tracks from OpenStreetMap (about a minute)...")
        print("Saved", download_rail_network())
        return
    files = [a for a in sys.argv[1:] if not a.startswith("--")] or \
        sorted(glob.glob(os.path.join(APP_DIR, "rail_trips_*.json")))
    app = QApplication(sys.argv)
    app.setStyle("Fusion")
    try:
        app.styleHints().setColorScheme(Qt.ColorScheme.Light)   # ignore Windows dark mode
    except AttributeError:
        pass
    app.setPalette(app.style().standardPalette())
    win = MainWindow(files)
    win.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
