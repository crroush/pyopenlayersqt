import json

from pyopenlayersqt import FastGeoPointsStyle, FastPointsStyle
from webengine_helpers import WebEngineTestCase


class FastLayerAlignmentTests(WebEngineTestCase):
    def test_fast_points_and_geopoints_stay_aligned_on_zoom_and_hidpi(self):
        widget = self.make_map(
            center=(40.0, -105.0),
            zoom=6,
            show_country_boundaries=False,
            map_background_color="#000000",
        )
        fp = widget.add_fast_points_layer(
            name="fp",
            style=FastPointsStyle(default_color=(255, 0, 0, 255), radius=5),
        )
        fp.add_points([(39.5, -104.5)], ids=["fp0"])

        fgp = widget.add_fast_geopoints_layer(
            name="fgp",
            style=FastGeoPointsStyle(
                default_point_rgba=(0, 255, 0, 255),
                point_radius=5,
            ),
            show_ellipses=False,
        )
        fgp.add_points_with_ellipses(
            [(40.5, -105.5)], [1000.0], [500.0], [0.0], ids=["fgp0"]
        )

        self.wait_for(lambda: self.ready_events)

        # Verify canvasFunction does not double-scale canvas dimensions when
        # pixelRatio > 1 (even when CI runs at devicePixelRatio == 1).
        for layer_id in (fp.id, fgp.id):
            dims = self.js(
                f"""(() => {{
                  const entry = window._pyolqt_state.layers.get({json.dumps(layer_id)});
                  const map = window._pyolqt_state.map;
                  const view = map.getView();
                  const extent = view.calculateExtent(map.getSize());
                  const res = view.getResolution();
                  const proj = view.getProjection();
                  const results = [];
                  for (const pr of [1, 1.5, 2]) {{
                    const size = [
                      (extent[2] - extent[0]) / res * pr,
                      (extent[3] - extent[1]) / res * pr,
                    ];
                    const cvs = entry.source.canvasFunction_(extent, res, pr, size, proj);
                    results.push({{
                      pr,
                      expectedW: Math.round(size[0]),
                      expectedH: Math.round(size[1]),
                      actualW: cvs.width,
                      actualH: cvs.height,
                    }});
                  }}
                  return results;
                }})()"""
            )
            for item in dims:
                self.assertEqual(item["actualW"], item["expectedW"])
                self.assertEqual(item["actualH"], item["expectedH"])

        # Verify actual painted centroids stay locked to geographic pixels across zooms.
        for zoom in (6, 8):
            widget.set_zoom(zoom)
            self.wait_for(
                lambda z=zoom: abs(
                    self.js("window._pyolqt_state.map.getView().getZoom()") - z
                )
                < 1e-6
            )
            res = self.js(
                """(() => {
                  const map = window._pyolqt_state.map;
                  map.renderSync();
                  const dpr = window.devicePixelRatio || 1;
                  const c = map.getViewport().querySelector('canvas');
                  const ctx = c.getContext('2d');
                  const img = ctx.getImageData(0, 0, c.width, c.height).data;
                  function centroid(pred) {
                    let sx = 0, sy = 0, n = 0;
                    for (let y = 0; y < c.height; y++) {
                      for (let x = 0; x < c.width; x++) {
                        const i = (y * c.width + x) * 4;
                        if (pred(img[i], img[i+1], img[i+2], img[i+3])) {
                          sx += x + 0.5;
                          sy += y + 0.5;
                          n++;
                        }
                      }
                    }
                    return n ? [sx / n / dpr, sy / n / dpr] : null;
                  }
                  return {
                    fpDrawn: centroid((r, g, b, a) => r > 200 && g < 50 && b < 50 && a > 200),
                    fpTrue: map.getPixelFromCoordinate(ol.proj.fromLonLat([-104.5, 39.5])),
                    fgpDrawn: centroid((r, g, b, a) => g > 200 && r < 50 && b < 50 && a > 200),
                    fgpTrue: map.getPixelFromCoordinate(ol.proj.fromLonLat([-105.5, 40.5])),
                  };
                })()"""
            )
            self.assertIsNotNone(res["fpDrawn"])
            self.assertIsNotNone(res["fgpDrawn"])
            self.assertAlmostEqual(res["fpDrawn"][0], res["fpTrue"][0], delta=1.5)
            self.assertAlmostEqual(res["fpDrawn"][1], res["fpTrue"][1], delta=1.5)
            self.assertAlmostEqual(res["fgpDrawn"][0], res["fgpTrue"][0], delta=1.5)
            self.assertAlmostEqual(res["fgpDrawn"][1], res["fgpTrue"][1], delta=1.5)
