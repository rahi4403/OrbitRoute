from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
import pandas as pd
import numpy as np
import networkx as nx
from scipy.spatial import cKDTree
from skyfield.api import load, EarthSatellite, wgs84
from datetime import timedelta
import json

app = FastAPI(title="OrbitRoute API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

CONSTELLATIONS = {
    "starlink": "https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=json",
    "oneweb":   "https://celestrak.org/NORAD/elements/gp.php?GROUP=oneweb&FORMAT=json",
    "stations": "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json",
    "gps":      "https://celestrak.org/NORAD/elements/gp.php?GROUP=gps-ops&FORMAT=json",
}

GROUND_STATIONS = {
    "Kolkata":  (22.5726, 88.3639),
    "New York": (40.7128, -74.0060),
    "London":   (51.5074, -0.1278),
    "Tokyo":    (35.6762, 139.6503),
    "Sydney":   (-33.8688, 151.2093),
}

EARTH_RADIUS_KM = 6371.0
eph = load("de421.bsp")
earth = eph["earth"]
sun = eph["sun"]
ts = load.timescale()


def load_live(names, limit=200):
    sats, rows = [], []
    for name in names:
        if name not in CONSTELLATIONS:
            continue
        data = load.open(CONSTELLATIONS[name], filename=f"{name}.json")
        records = json.load(data)[:limit]
        for rec in records:
            sat = EarthSatellite.from_omm(ts, rec)
            sats.append(sat)
            rows.append({"name": sat.name, "constellation": name})
    return sats, pd.DataFrame(rows)


def has_los(p1, p2):
    v = p2 - p1
    t = np.clip(-np.dot(p1, v) / np.dot(v, v), 0.0, 1.0)
    return np.linalg.norm(p1 + t * v) > EARTH_RADIUS_KM


@app.get("/")
def home():
    return {"status": "OrbitRoute API is running!"}


@app.get("/api/benchmark")
def get_benchmark():
    df = pd.read_csv("leo_routing_benchmark.csv")
    return df.fillna("").to_dict(orient="records")


@app.get("/api/route")
def get_route(
    constellations: str = "starlink,oneweb",
    src: str = "Kolkata",
    dst: str = "New York",
    energy_penalty: float = 15.0,
    limit: int = 200,
    time_offset_min: int = 0,     # Feature 2: 0 to 90 minute scrubber
    exclude: str = "",            # Feature 1: comma-separated failed satellite names
):
    names = [c.strip().lower() for c in constellations.split(",") if c.strip()]
    excluded_set = {e.strip() for e in exclude.split(",") if e.strip()}

    sats, df = load_live(names, limit=limit)
    now = ts.from_datetime(ts.now().utc_datetime() + timedelta(minutes=time_offset_min))

    # Feature 3: Real Sun subpoint for Day/Night Terminator
    sun_pos = earth.at(now).observe(sun).apparent()
    sun_latlon = wgs84.latlon_of(sun_pos)
    sun_lat = float(sun_latlon[0].degrees)
    sun_lng = float(sun_latlon[1].degrees)

    sat_pos = np.array([s.at(now).position.km for s in sats])

    G = nx.Graph()
    rng = np.random.default_rng(42)
    all_satellites = []

    for i, row in df.iterrows():
        sat_name = row["name"]
        sunlit = bool(sats[i].at(now).is_sunlit(eph))
        bat = float(rng.uniform(60, 100) if sunlit else rng.uniform(15, 65))
        failed = sat_name in excluded_set

        # Feature 5: Send entire constellation cloud to frontend
        all_satellites.append({
            "name": sat_name,
            "constellation": row["constellation"],
            "battery_pct": round(bat, 1),
            "in_sunlight": sunlit,
            "failed": failed,
            "pos": [round(float(c), 2) for c in sat_pos[i]],
        })

        # Skip failed satellites when building routing graph
        if failed:
            continue

        G.add_node(
            i,
            node_type="satellite",
            name=sat_name,
            constellation=row["constellation"],
            pos=sat_pos[i],
            in_sunlight=sunlit,
            battery_pct=round(bat, 1),
        )

    tree = cKDTree(sat_pos)
    for i, j in tree.query_pairs(r=2500.0):
        if i in G and j in G and has_los(sat_pos[i], sat_pos[j]):
            dist = float(np.linalg.norm(sat_pos[i] - sat_pos[j]))
            lat_ms = (dist / 299792.458) * 1000.0
            min_b = min(G.nodes[i]["battery_pct"], G.nodes[j]["battery_pct"]) / 100.0
            G.add_edge(
                i,
                j,
                distance_km=round(dist, 2),
                latency_ms=round(lat_ms, 3),
                energy_cost=round(lat_ms + energy_penalty * (1.0 - min_b) ** 2, 3),
            )

    for city, (lat, lon) in GROUND_STATIONS.items():
        gs_pos = wgs84.latlon(lat, lon).at(now).position.km
        G.add_node(
            city,
            node_type="ground_station",
            name=city,
            pos=gs_pos,
            in_sunlight=True,
            battery_pct=100.0,
        )
        for idx in tree.query_ball_point(gs_pos, r=2000.0):
            if idx not in G:
                continue
            dist = float(np.linalg.norm(gs_pos - sat_pos[idx]))
            lat_ms = (dist / 299792.458) * 1000.0
            min_b = G.nodes[idx]["battery_pct"] / 100.0
            G.add_edge(
                city,
                idx,
                distance_km=round(dist, 2),
                latency_ms=round(lat_ms, 3),
                energy_cost=round(lat_ms + energy_penalty * (1.0 - min_b) ** 2, 3),
            )

    if not nx.has_path(G, src, dst):
        return {
            "connected": False,
            "message": f"No live path between {src} and {dst}.",
            "sun_lat": round(sun_lat, 2),
            "sun_lng": round(sun_lng, 2),
            "all_satellites": all_satellites,
        }

    def serialize(path):
        return {
            "nodes": [
                {
                    "name": G.nodes[n]["name"],
                    "battery_pct": G.nodes[n]["battery_pct"],
                    "in_sunlight": G.nodes[n]["in_sunlight"],
                    "pos": [round(float(c), 2) for c in G.nodes[n]["pos"]],
                }
                for n in path
            ],
            "latency_ms": round(
                sum(G[u][v]["latency_ms"] for u, v in zip(path[:-1], path[1:])), 2
            ),
            "hops": len(path) - 1,
            "min_battery": round(min(G.nodes[n]["battery_pct"] for n in path), 1),
            "avg_battery": round(
                float(np.mean([G.nodes[n]["battery_pct"] for n in path])), 1
            ),
        }

    return {
        "connected": True,
        "timestamp_utc": now.utc_iso(),
        "time_offset_min": time_offset_min,
        "excluded": list(excluded_set),
        "sun_lat": round(sun_lat, 2),
        "sun_lng": round(sun_lng, 2),
        "total_satellites": len(sats),
        "total_links": G.number_of_edges(),
        "baseline": serialize(nx.shortest_path(G, src, dst, weight="latency_ms")),
        "energy_aware": serialize(nx.shortest_path(G, src, dst, weight="energy_cost")),
        "all_satellites": all_satellites,
    }