import * as LeafletModule from 'leaflet';
import * as maplibregl from 'maplibre-gl';

var L = LeafletModule.default || LeafletModule;

var MaplibreGL = L.Layer.extend({
    options: {
        updateInterval: 32,
        // How much to extend the overlay view (relative to map size)
        // e.g. 0.1 would be 10% of map view in each direction
        padding: 0.1,
        // whether or not to register the mouse and keyboard
        // events on the maplibre overlay
        interactive: false,
        // set the tilepane as the default pane to draw gl tiles
        pane: 'tilePane'
    },

    initialize: function (options) {
        L.setOptions(this, options);

        // setup throttling the update event when panning
        this._throttledUpdate = L.Util.throttle(this._update, this.options.updateInterval, this);
    },

    onAdd: function (map) {
        if (!this._container) {
            this._initContainer();
        }

        var paneName = this.getPaneName();
        map.getPane(paneName).appendChild(this._container);

        this._initGL();

        this._offset = this._map.containerPointToLayerPoint([0, 0]);

        // work around https://github.com/mapbox/mapbox-gl-leaflet/issues/47
        if (map.options.zoomAnimation) {
            L.DomEvent.on(map._proxy, L.DomUtil.TRANSITION_END, this._transitionEnd, this);
        }
    },

    onRemove: function (map) {
        if (this._map._proxy && this._map.options.zoomAnimation) {
            L.DomEvent.off(this._map._proxy, L.DomUtil.TRANSITION_END, this._transitionEnd, this);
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
    },

    getEvents: function () {
        return {
            move: this._throttledUpdate, // sensibly throttle updating while panning
            zoomanim: this._animateZoom, // applies the zoom animation to the <canvas>
            zoom: this._pinchZoom, // animate every zoom event for smoother pinch-zooming
            zoomstart: this._zoomStart, // flag starting a zoom to disable panning
            zoomend: this._zoomEnd,
            resize: this._resize
        };
    },

    // https://leafletjs.com/reference.html#layer-getattribution
    getAttribution: function () {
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
                        var source = style.sources[sourceId];
                        var attribution = source && source.attribution;

                        if (typeof attribution === 'string') {
                            attribution = attribution.trim();
                            return attribution || null;
                        }

                        if (source && Object.prototype.hasOwnProperty.call(source, 'attribution') && attribution !== undefined) {
                            return null;
                        }

                        var mapSource = map.getSource && map.getSource(sourceId);
                        attribution = mapSource && mapSource.attribution;
                        return typeof attribution === 'string' ? attribution.trim() || null : null;
                    })
                    .filter(Boolean) // Remove null/undefined/empty values
                    .filter(function (attribution, index, attributions) {
                        // Deduplicate identical attributions from multiple sources
                        return attributions.indexOf(attribution) === index;
                    })
                    .join(', ');
            }
        }

        return '';
    },

    getMaplibreMap: function () {
        return this._glMap;
    },

    getCanvas: function () {
        return this._glMap.getCanvas();
    },

    getSize: function () {
        return this._map.getSize().multiplyBy(1 + this.options.padding * 2);
    },

    getBounds: function () {
        var halfSize = this.getSize().multiplyBy(0.5);
        var center = this._map.latLngToContainerPoint(this._map.getCenter());
        return L.latLngBounds(
            this._map.containerPointToLatLng(center.subtract(halfSize)),
            this._map.containerPointToLatLng(center.add(halfSize))
        );
    },

    getContainer: function () {
        return this._container;
    },

    // returns the pane name set in options if it is a valid pane, defaults to tilePane
    getPaneName: function () {
        return this._map.getPane(this.options.pane) ? this.options.pane : 'tilePane';
    },

    _roundPoint: function (p) {
        return { x: Math.round(p.x), y: Math.round(p.y) };
    },

    _initContainer: function () {
        var container = this._container = L.DomUtil.create('div', 'leaflet-gl-layer');
        this._resizeContainer();

        var offset = this._map.getSize().multiplyBy(this.options.padding);

        var topLeft = this._map.containerPointToLayerPoint([0, 0]).subtract(offset);

        L.DomUtil.setPosition(container, this._roundPoint(topLeft));
    },

    _resizeContainer: function () {
        var size = this.getSize();
        this._container.style.width = size.x + 'px';
        this._container.style.height = size.y + 'px';
    },

    _initGL: function () {
        var center = this._map.getCenter();

        var options = L.extend({}, this.options, {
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
        var _updateAttribution = function () {
            if (!_map || !_map.attributionControl) {
                return;
            }

            var nextAttribution = _getAttribution();
            if (nextAttribution === _currentAttribution) {
                return;
            }

            if (_currentAttribution) {
                _map.attributionControl.removeAttribution(_currentAttribution);
            }
            if (nextAttribution) {
                _map.attributionControl.addAttribution(nextAttribution);
            }

            _currentAttribution = nextAttribution;
        };

        this._glMap.on('styledata', _updateAttribution);
        this._glMap.on('sourcedata', function (e) {
            if (e && (e.sourceDataType === 'metadata' || !e.sourceDataType)) {
                _updateAttribution();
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
        L.DomUtil.addClass(canvas, 'leaflet-image-layer');
        L.DomUtil.addClass(canvas, 'leaflet-zoom-animated');

        if (this.options.interactive) {
            L.DomUtil.addClass(canvas, 'leaflet-interactive');
        }
        if (this.options.className) {
            L.DomUtil.addClass(canvas, this.options.className);
        }
    },

    _update: function (e) {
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
    },

    _transformGL: function (gl) {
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
    },

    // update the map constantly during a pinch zoom
    _pinchZoom: function (e) {
        this._glMap.jumpTo({
            zoom: this._map.getZoom() - 1,
            center: this._map.getCenter()
        });
    },

    // borrowed from leaflet.ImageOverlay
    // https://github.com/Leaflet/Leaflet/blob/master/src/layer/ImageOverlay.js#L139-L144
    _animateZoom: function (e) {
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
    },

    _zoomStart: function (e) {
        this._zooming = true;
    },

    _zoomEnd: function () {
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
    },

    _transitionEnd: function (e) {
        L.Util.requestAnimFrame(function () {
            // The layer can be removed between the event and this frame, which leaves _map and _glMap null.
            if (!this._map || !this._glMap) { return; }

            var zoom = this._map.getZoom();
            var center = this._map.getCenter();
            var offset = this._map.latLngToContainerPoint(
                this._map.getBounds().getNorthWest()
            );
            this._resizeContainer();

            // reset the scale and offset
            L.DomUtil.setTransform(this._glMap._actualCanvas, offset, 1);

            // enable panning once the gl map is ready again
            this._glMap.once('moveend', L.Util.bind(function () {
                this._zoomEnd();
            }, this));

            // update the map position
            this._glMap.jumpTo({
                center: center,
                zoom: zoom - 1
            });
        }, this);
    },

    _resize: function (e) {
        this._transitionEnd(e);
    }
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
