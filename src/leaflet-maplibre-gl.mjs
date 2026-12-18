import * as LeafletModule from 'leaflet';
import * as maplibregl from 'maplibre-gl';

var L = LeafletModule.default || LeafletModule;

var isLeaflet1 = L.version.startsWith('1.');

// One class for Leaflet 1.9 and 2.0, as described in
// https://github.com/Leaflet/Leaflet/blob/main/MIGRATION.md#11-support-1x-and-20-from-one-release
class MaplibreGL extends L.Layer {
    constructor(options) {
        // Leaflet 1 calls initialize() (set below) from its constructor with these options
        super(options);
        if (!isLeaflet1) {
            this._init(options);
        }
    }

    _init(options) {
        L.Util.setOptions(this, options);

        // setup throttling the update event when panning
        this._throttledUpdate = L.Util.throttle(this._update, this.options.updateInterval, this);
    }

    onAdd(map) {
        if (!this._container) {
            this._initContainer();
        }

        var paneName = this.getPaneName();
        map.getPane(paneName).appendChild(this._container);

        this._initGL();

        this._offset = this._map.containerPointToLayerPoint([0, 0]);

        // work around https://github.com/mapbox/mapbox-gl-leaflet/issues/47
        if (map.options.zoomAnimation) {
            L.DomEvent.on(map._proxy, 'transitionend', this._transitionEnd, this);
        }
    }

    onRemove(map) {
        if (this._map._proxy && this._map.options.zoomAnimation) {
            L.DomEvent.off(this._map._proxy, 'transitionend', this._transitionEnd, this);
        }
        var paneName = this.getPaneName();
        map.getPane(paneName).removeChild(this._container);

        // Leaflet registers the layer before onAdd runs, so a MapLibre
        // constructor that throws (for example when WebGL is unavailable)
        // leaves a layer without a GL map that Leaflet still asks to remove.
        if (this._glMap) {
            this._glMap.remove();
        }
        this._glMap = null;
    }

    getEvents() {
        return {
            move: this._throttledUpdate, // sensibly throttle updating while panning
            zoomanim: this._animateZoom, // applies the zoom animation to the <canvas>
            zoom: this._pinchZoom, // animate every zoom event for smoother pinch-zooming
            zoomstart: this._zoomStart, // flag starting a zoom to disable panning
            zoomend: this._zoomEnd,
            resize: this._resize
        };
    }

    // https://leafletjs.com/reference.html#layer-getattribution
    getAttribution() {
        // Return custom attribution if specified in options
        if (this.options.attributionControl) {
            return this.options.attributionControl.customAttribution;
        }

        // Gather attributions from MapLibre styles
        var map = this._glMap;
        if (map && this.options.attributionControl !== false) {
            var style = map.getStyle();
            if (style && style.sources) {
                return Object.keys(style.sources)
                    .map(function (sourceId) {
                        var source = map.getSource(sourceId);
                        return (source && typeof source.attribution === 'string') ? source.attribution.trim() : null;
                    })
                    .filter(Boolean) // Remove null/undefined values
                    .filter(function (attribution, index, attributions) {
                        // Deduplicate identical attributions from multiple sources
                        return attributions.indexOf(attribution) === index;
                    })
                    .join(', ');
            }
        }

        return '';
    }

    getMaplibreMap() {
        return this._glMap;
    }

    getCanvas() {
        return this._glMap.getCanvas();
    }

    getSize() {
        return this._map.getSize().multiplyBy(1 + this.options.padding * 2);
    }

    getBounds() {
        var halfSize = this.getSize().multiplyBy(0.5);
        var center = this._map.latLngToContainerPoint(this._map.getCenter());
        return new L.LatLngBounds(
            this._map.containerPointToLatLng(center.subtract(halfSize)),
            this._map.containerPointToLatLng(center.add(halfSize))
        );
    }

    getContainer() {
        return this._container;
    }

    // returns the pane name set in options if it is a valid pane, defaults to tilePane
    getPaneName() {
        return this._map.getPane(this.options.pane) ? this.options.pane : 'tilePane';
    }

    _roundPoint(p) {
        return { x: Math.round(p.x), y: Math.round(p.y) };
    }

    _initContainer() {
        var container = this._container = L.DomUtil.create('div', 'leaflet-gl-layer');
        this._resizeContainer();

        var offset = this._map.getSize().multiplyBy(this.options.padding);

        var topLeft = this._map.containerPointToLayerPoint([0, 0]).subtract(offset);

        L.DomUtil.setPosition(container, this._roundPoint(topLeft));
    }

    _resizeContainer() {
        var size = this.getSize();
        this._container.style.width = size.x + 'px';
        this._container.style.height = size.y + 'px';
    }

    _initGL() {
        var center = this._map.getCenter();

        var options = Object.assign({}, this.options, {
            container: this._container,
            center: [center.lng, center.lat],
            zoom: this._map.getZoom() - 1,
            attributionControl: false,
            // Leaflet owns the camera. The layer's `interactive` option only lets
            // pointer events reach the canvas for MapLibre's map events.
            interactive: false
        });

        this._glMap = new maplibregl.Map(options);

        var _map = this._map;
        var _currentAttribution = this.getAttribution();
        var _getAttribution = this.getAttribution.bind(this);
        this._glMap.on('load', function () {
            // Force attribution update
            if (_map && _map.attributionControl) {
                _map.attributionControl.removeAttribution(_currentAttribution);
                _map.attributionControl.addAttribution(_getAttribution());
            }
        });

        // Allow the GL map to follow Leaflet beyond the usual latitude range.
        if (this._glMap.setTransformConstrain) {
            this._glMap.setTransformConstrain(function (center, zoom) {
                return { center: center, zoom: zoom };
            });
        } else {
            var transform = this._glMap.transform;
            var transformProto = Object.getPrototypeOf(transform);

            var latRangeDescriptor = Object.getOwnPropertyDescriptor(transformProto, 'latRange');
            if (!latRangeDescriptor || latRangeDescriptor.set || latRangeDescriptor.writable) {
                transform.latRange = null;
            }

            var maxValidLatitudeDescriptor = Object.getOwnPropertyDescriptor(transformProto, 'maxValidLatitude');
            if (!maxValidLatitudeDescriptor || maxValidLatitudeDescriptor.set || maxValidLatitudeDescriptor.writable) {
                transform.maxValidLatitude = Infinity;
            }

            if (transform._helper && transform._helper._latRange) {
                transform._helper._latRange = [-Infinity, Infinity];
            }
        }

        this._transformGL(this._glMap);

        if (this._glMap._canvas.canvas) {
            // older versions of mapbox-gl surfaced the canvas differently
            this._glMap._actualCanvas = this._glMap._canvas.canvas;
        } else {
            this._glMap._actualCanvas = this._glMap._canvas;
        }


        // treat child <canvas> element like leaflet.ImageOverlay
        var canvas = this._glMap._actualCanvas;
        canvas.classList.add('leaflet-image-layer');
        canvas.classList.add('leaflet-zoom-animated');

        if (this.options.interactive) {
            canvas.classList.add('leaflet-interactive');
        }
        if (this.options.className) {
            // className can hold several space-separated classes
            canvas.classList.add(...L.Util.splitWords(this.options.className));
        }
    }

    _update(e) {
        if (!this._map) {
            return;
        }
        // update the offset so we can correct for it later when we zoom
        this._offset = this._map.containerPointToLayerPoint([0, 0]);

        if (this._zooming) {
            return;
        }

        var container = this._container,
            gl = this._glMap,
            offset = this._map.getSize().multiplyBy(this.options.padding),
            topLeft = this._map.containerPointToLayerPoint([0, 0]).subtract(offset);

        L.DomUtil.setPosition(container, this._roundPoint(topLeft));

        this._transformGL(gl);
    }

    _transformGL(gl) {
        var center = this._map.getCenter();
        var zoom = this._map.getZoom() - 1;
        gl.jumpTo({
            center: [center.lng, center.lat],
            zoom: zoom
        });
        // Leaflet can zoom past the GL map's minZoom/maxZoom, where MapLibre itself
        // would stop zooming, so hide the canvas there (#69).
        gl.getCanvas().style.visibility =
            zoom < gl.getMinZoom() || zoom > gl.getMaxZoom() ? 'hidden' : '';
    }

    // update the map constantly during a pinch zoom
    _pinchZoom(e) {
        this._glMap.jumpTo({
            zoom: this._map.getZoom() - 1,
            center: this._map.getCenter()
        });
    }

    // borrowed from leaflet.ImageOverlay
    // https://github.com/Leaflet/Leaflet/blob/master/src/layer/ImageOverlay.js#L139-L144
    _animateZoom(e) {
        var scale = this._map.getZoomScale(e.zoom);
        var padding = this._map.getSize().multiplyBy(this.options.padding * scale);
        var viewHalf = this.getSize()._divideBy(2);
        // corrections for padding (scaled), adapted from
        // https://github.com/Leaflet/Leaflet/blob/master/src/map/Map.js#L1490-L1508
        var topLeft = this._map.project(e.center, e.zoom)
            ._subtract(viewHalf)
            ._add(this._map._getMapPanePos()
                .add(padding))._round();
        var offset = this._map.project(this._map.getBounds().getNorthWest(), e.zoom)
            ._subtract(topLeft);

        L.DomUtil.setTransform(
            this._glMap._actualCanvas,
            offset.subtract(this._offset),
            scale
        );
    }

    _zoomStart(e) {
        this._zooming = true;
    }

    _zoomEnd() {
        // Same guard as _update: a removed layer has no map to align.
        if (!this._map || !this._glMap) { return; }

        var scale = this._map.getZoomScale(this._map.getZoom());

        L.DomUtil.setTransform(
            this._glMap._actualCanvas,
            // https://github.com/mapbox/mapbox-gl-leaflet/pull/130
            null,
            scale
        );

        this._zooming = false;

        this._update();
    }

    _transitionEnd(e) {
        requestAnimationFrame(function () {
            // The layer can be removed between the event and this frame, which leaves _map and _glMap null.
            if (!this._map || !this._glMap) { return; }

            var zoom = this._map.getZoom();
            var center = this._map.getCenter();
            // Leaflet 2 returns fractional pixels here, where Leaflet 1 rounded them
            var offset = this._roundPoint(this._map.latLngToContainerPoint(
                this._map.getBounds().getNorthWest()
            ));
            this._resizeContainer();

            // reset the scale and offset
            L.DomUtil.setTransform(this._glMap._actualCanvas, offset, 1);

            // enable panning once the gl map is ready again
            this._glMap.once('moveend', function () {
                this._zoomEnd();
            }.bind(this));

            // update the map position
            this._glMap.jumpTo({
                center: center,
                zoom: zoom - 1
            });
        }.bind(this));
    }

    _resize(e) {
        this._transitionEnd(e);
    }
}

if (isLeaflet1) {
    // Leaflet 1 keeps defaults on the prototype, and without a copy of its own,
    // mergeOptions would change the defaults of every L.Layer
    MaplibreGL.prototype.options = Object.create(L.Layer.prototype.options);

    // Subclasses made with Leaflet 1 extend() call initialize() instead of the constructor
    MaplibreGL.prototype.initialize = MaplibreGL.prototype._init;

    // Leaflet 1 extend() copies only the parent's own statics, so subclasses would lose these
    ['extend', 'include', 'mergeOptions', 'addInitHook'].forEach(function (key) {
        MaplibreGL[key] = L.Layer[key];
    });
}

MaplibreGL.mergeOptions({
    updateInterval: 32,
    // How much to extend the overlay view (relative to map size)
    // e.g. 0.1 would be 10% of map view in each direction
    padding: 0.1,
    // whether or not to register the mouse and keyboard
    // events on the maplibre overlay
    interactive: false,
    // set the tilepane as the default pane to draw gl tiles
    pane: 'tilePane'
});

var maplibreGL = function (options) {
    return new MaplibreGL(options);
};

if (Object.isExtensible(L)) {
    L.MaplibreGL = MaplibreGL;
    L.maplibreGL = maplibreGL;
}

export { MaplibreGL, maplibreGL };
export default maplibreGL;
