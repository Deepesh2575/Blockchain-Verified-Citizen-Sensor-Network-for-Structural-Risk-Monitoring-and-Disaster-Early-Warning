import type { StyleSpecification } from "maplibre-gl";

export const CARTO_DARK_STYLE_URL =
  "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

function buildTacticalGridFeatures() {
  const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];

  // Global coarse graticule (every 10 deg)
  for (let lon = -180; lon <= 180; lon += 10) {
    features.push({
      type: "Feature",
      properties: { kind: "global" },
      geometry: {
        type: "LineString",
        coordinates: [
          [lon, -80],
          [lon, 80],
        ],
      },
    });
  }
  for (let lat = -80; lat <= 80; lat += 10) {
    features.push({
      type: "Feature",
      properties: { kind: "global" },
      geometry: {
        type: "LineString",
        coordinates: [
          [-180, lat],
          [180, lat],
        ],
      },
    });
  }

  // Regional fine tactical mesh grid around primary sensor zones (Delhi NCR & Mumbai)
  const zones = [
    { lat: 28.6139, lon: 77.209, span: 0.35, step: 0.025 },
    { lat: 19.076, lon: 72.8777, span: 0.35, step: 0.025 },
  ];

  for (const z of zones) {
    for (let dx = -z.span; dx <= z.span + 1e-6; dx += z.step) {
      const x = Number((z.lon + dx).toFixed(4));
      features.push({
        type: "Feature",
        properties: { kind: "local" },
        geometry: {
          type: "LineString",
          coordinates: [
            [x, z.lat - z.span],
            [x, z.lat + z.span],
          ],
        },
      });
    }
    for (let dy = -z.span; dy <= z.span + 1e-6; dy += z.step) {
      const y = Number((z.lat + dy).toFixed(4));
      features.push({
        type: "Feature",
        properties: { kind: "local" },
        geometry: {
          type: "LineString",
          coordinates: [
            [z.lon - z.span, y],
            [z.lon + z.span, y],
          ],
        },
      });
    }
  }

  return features;
}

export const OFFLINE_DARK_MAP_STYLE: StyleSpecification = {
  version: 8,
  name: "Offline Tactical Grid",
  sources: {
    "tactical-grid": {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: buildTacticalGridFeatures(),
      },
    },
  },
  layers: [
    {
      id: "background",
      type: "background",
      paint: {
        "background-color": "#040914",
      },
    },
    {
      id: "tactical-grid-global",
      type: "line",
      source: "tactical-grid",
      filter: ["==", ["get", "kind"], "global"],
      paint: {
        "line-color": "#0f2744",
        "line-width": 1,
        "line-opacity": 0.65,
      },
    },
    {
      id: "tactical-grid-local",
      type: "line",
      source: "tactical-grid",
      filter: ["==", ["get", "kind"], "local"],
      paint: {
        "line-color": "#164e63",
        "line-width": 1,
        "line-opacity": 0.45,
      },
    },
  ],
};
