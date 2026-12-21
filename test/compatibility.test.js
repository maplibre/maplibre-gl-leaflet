var assert = require('node:assert/strict');
var fs = require('node:fs');
var test = require('node:test');
var vm = require('node:vm');

function loadPlugin(maplibregl) {
    var leaflet = {
        Layer: {
            extend: function (definition) {
                function Layer() {}
                Layer.prototype = definition;
                return Layer;
            }
        },
        DomUtil: { addClass: function () {} },
        extend: Object.assign
    };
    maplibregl = maplibregl || {};
    var module = { exports: {} };
    var filename = require.resolve('@maplibre/maplibre-gl-leaflet/leaflet-maplibre-gl');

    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        exports: module.exports,
        module: module,
        require: function (name) {
            if (name === 'leaflet') {
                return leaflet;
            }
            assert.equal(name, 'maplibre-gl');
            return maplibregl;
        }
    });

    return {
        leaflet: leaflet,
        plugin: module.exports
    };
}

function createLayer(plugin) {
    var layer = Object.create(plugin.MaplibreGL.prototype);
    layer._map = {
        getCenter: function () {
            return { lng: 7, lat: 46 };
        },
        getZoom: function () {
            return 9;
        }
    };
    return layer;
}

test('keeps the existing UMD API and updates MapLibre through jumpTo', function () {
    var loaded = loadPlugin();

    assert.equal(loaded.leaflet.MaplibreGL, loaded.plugin.MaplibreGL);
    assert.equal(loaded.leaflet.maplibreGL, loaded.plugin.maplibreGL);
    assert.ok(loaded.plugin.maplibreGL() instanceof loaded.plugin.MaplibreGL);

    var layer = createLayer(loaded.plugin);
    var view;
    var gl = createGLMap(0, 22);
    gl.jumpTo = function (options) {
        view = options;
    };

    layer._transformGL(gl);

    assert.deepEqual(Array.from(view.center), [7, 46]);
    assert.equal(view.zoom, 8);
});

function createGLMap(minZoom, maxZoom) {
    var canvas = { style: {} };
    return {
        jumpTo: function () {},
        getCanvas: function () {
            return canvas;
        },
        getMinZoom: function () {
            return minZoom;
        },
        getMaxZoom: function () {
            return maxZoom;
        }
    };
}

test('hides the GL canvas while the Leaflet zoom is outside the GL map zoom range', function () {
    var layer = createLayer(loadPlugin().plugin);
    var leafletZoom;
    layer._map.getZoom = function () {
        return leafletZoom;
    };
    var gl = createGLMap(6, 8);

    leafletZoom = 6; // MapLibre zoom 5, below minZoom
    layer._transformGL(gl);
    assert.equal(gl.getCanvas().style.visibility, 'hidden');

    leafletZoom = 7; // MapLibre zoom 6, at minZoom
    layer._transformGL(gl);
    assert.equal(gl.getCanvas().style.visibility, '');

    leafletZoom = 9; // MapLibre zoom 8, at maxZoom
    layer._transformGL(gl);
    assert.equal(gl.getCanvas().style.visibility, '');

    leafletZoom = 10; // MapLibre zoom 9, above maxZoom
    layer._transformGL(gl);
    assert.equal(gl.getCanvas().style.visibility, 'hidden');
});

test('turns off MapLibre camera handlers for an interactive layer', function () {
    var glOptions;
    function GLMap(options) {
        glOptions = options;
    }
    GLMap.prototype = Object.assign(createGLMap(0, 22), {
        on: function () {},
        setTransformConstrain: function () {},
        _canvas: {}
    });
    var layer = createLayer(loadPlugin({ Map: GLMap }).plugin);
    layer.options = { interactive: true, attributionControl: false };

    layer._initGL();

    assert.equal(glOptions.interactive, false);
});

function createRemovableLayer(plugin) {
    var layer = createLayer(plugin);
    var container = {};
    var pane = {
        removeChild: function (child) {
            assert.equal(child, container);
        }
    };
    layer.options = { pane: 'tilePane' };
    layer._container = container;
    layer._map = {
        _proxy: null,
        options: {},
        getPane: function () {
            return pane;
        }
    };
    return layer;
}

test('removes a layer whose GL map never initialised without throwing', function () {
    var layer = createRemovableLayer(loadPlugin().plugin);
    // new maplibregl.Map() threw inside onAdd (no WebGL), so _glMap was never assigned.

    assert.doesNotThrow(function () {
        layer.onRemove(layer._map);
    });
    assert.equal(layer._glMap, null);
});

test('removes an initialised GL map exactly once', function () {
    var layer = createRemovableLayer(loadPlugin().plugin);
    var removed = 0;
    layer._glMap = {
        remove: function () {
            removed += 1;
        }
    };

    layer.onRemove(layer._map);

    assert.equal(removed, 1);
    assert.equal(layer._glMap, null);
});

function createResizingLayer(loaded) {
    var frames = [];
    var views = [];
    var point = {
        subtract: function () { return point; },
        multiplyBy: function () { return point; }
    };
    loaded.leaflet.Util = {
        bind: function (fn, context) { return fn.bind(context); },
        requestAnimFrame: function (fn, context) { frames.push(fn.bind(context)); }
    };
    loaded.leaflet.DomUtil = { setTransform: function () {} };

    var layer = Object.create(loaded.plugin.MaplibreGL.prototype);
    layer.options = { padding: 0.1 };
    layer._container = { style: {} };
    layer._map = {
        getZoom: function () { return 9; },
        getCenter: function () { return { lng: 7, lat: 46 }; },
        getBounds: function () { return { getNorthWest: function () { return {}; } }; },
        getSize: function () { return point; },
        getZoomScale: function () { return 1; },
        latLngToContainerPoint: function () { return point; }
    };
    layer._glMap = {
        _actualCanvas: {},
        once: function () {},
        jumpTo: function (options) { views.push(options); }
    };
    return { layer: layer, frames: frames, views: views };
}

test('realigns MapLibre in the frame a resize schedules', function () {
    var resizing = createResizingLayer(loadPlugin());

    resizing.layer._resize();
    assert.equal(resizing.frames.length, 1);
    resizing.frames[0]();

    assert.equal(resizing.views.length, 1);
    assert.equal(resizing.views[0].zoom, 8);
});

test('ignores a resize frame that runs after the layer was removed', function () {
    var resizing = createResizingLayer(loadPlugin());

    resizing.layer._resize();
    // Leaflet's removeLayer nulls _map after onRemove has dropped _glMap; the frame is already queued.
    resizing.layer._glMap = null;
    resizing.layer._map = null;

    assert.doesNotThrow(resizing.frames[0]);
    assert.equal(resizing.views.length, 0);
});

test('ignores a zoom end that arrives after the layer was removed', function () {
    var resizing = createResizingLayer(loadPlugin());
    resizing.layer._glMap = null;
    resizing.layer._map = null;

    assert.doesNotThrow(function () {
        resizing.layer._zoomEnd();
    });
});

test('loads the ESM build with the installed MapLibre GL JS v6 peer', async function () {
    var previousWindow = global.window;
    var previousDocument = global.document;
    var previousScreen = global.screen;
    var createdNavigator = !global.navigator;

    global.window = global;
    global.screen = { deviceXDPI: 1, logicalXDPI: 1 };
    global.document = {
        documentElement: { style: {} },
        createElement: function () {
            return { getContext: function () {}, style: {} };
        }
    };
    if (createdNavigator) {
        global.navigator = { platform: '', userAgent: '' };
    }

    try {
        var plugin = await import('@maplibre/maplibre-gl-leaflet');
        var maplibreVersion = require('maplibre-gl/package.json').version;

        assert.equal(typeof plugin.MaplibreGL, 'function');
        assert.equal(typeof plugin.maplibreGL, 'function');
        assert.equal(maplibreVersion.split('.')[0], '6');
    } finally {
        global.window = previousWindow;
        global.document = previousDocument;
        global.screen = previousScreen;
        if (createdNavigator) {
            delete global.navigator;
        }
    }
});

test('deduplicates identical attributions across style sources', function () {
    var layer = createLayer(loadPlugin().plugin);
    layer.options = {};
    layer._glMap = {
        getStyle: function () {
            return { sources: { a: {}, b: {}, c: {}, d: {} } };
        },
        getSource: function (id) {
            var attributions = {
                a: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap',
                b: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap',
                c: 'Other attribution',
                d: null
            };
            return { attribution: attributions[id] };
        }
    };

    assert.equal(
        layer.getAttribution(),
        'OpenFreeMap © OpenMapTiles Data from OpenStreetMap, Other attribution'
    );
});

test('getAttribution reads attribution from style.sources, trims, ignores invalid values, and dedupes', function () {
    var layer = createLayer(loadPlugin().plugin);
    var sourceReads = 0;
    layer.options = {};
    layer._glMap = {
        getStyle: function () {
            return {
                sources: {
                    a: { attribution: ' OpenFreeMap © OpenMapTiles Data from OpenStreetMap ' },
                    b: { attribution: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap' },
                    c: { attribution: 'Other attribution' },
                    d: { attribution: null },
                    e: { attribution: 42 },
                    f: { attribution: '' }
                }
            };
        },
        getSource: function () {
            sourceReads += 1;
            return { attribution: 'should not be used' };
        }
    };

    assert.equal(
        layer.getAttribution(),
        'OpenFreeMap © OpenMapTiles Data from OpenStreetMap, Other attribution'
    );
    assert.equal(sourceReads, 0);
});

function createAttributionLayer(options) {
    options = options || {};
    var handlers = {};
    var style = options.style || { sources: {} };
    var sources = options.sources || {};
    function GLMap() {
        this._canvas = {};
    }
    GLMap.prototype = Object.assign(createGLMap(0, 22), {
        on: function (name, fn) {
            handlers[name] = handlers[name] || [];
            handlers[name].push(fn);
        },
        once: function () {},
        setTransformConstrain: function () {},
        getStyle: function () {
            return style;
        },
        getSource: function (id) {
            return sources[id];
        }
    });

    var loaded = loadPlugin({ Map: GLMap });
    var layer = createLayer(loaded.plugin);
    layer.options = options.layerOptions || {};
    layer._map = {
        getCenter: function () { return { lng: 7, lat: 46 }; },
        getZoom: function () { return 9; },
        attributionControl: options.attributionControl || null
    };
    layer._container = { style: {} };
    layer._initGL();

    return {
        layer: layer,
        setStyle: function (nextStyle) { style = nextStyle; },
        setSource: function (id, source) { sources[id] = source; },
        fire: function (name, event) {
            (handlers[name] || []).forEach(function (fn) { fn(event); });
        }
    };
}

test('styledata updates attribution A -> B: old removed, new added', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { a: { attribution: 'A' } } },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.fire('styledata');
    assert.deepEqual(calls, []);

    fixture.setStyle({ sources: { a: { attribution: 'B' } } });
    fixture.fire('styledata');

    assert.deepEqual(calls, [['remove', 'A'], ['add', 'B']]);
});

test('unchanged attribution emits no duplicate add/remove', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { a: { attribution: 'Same' } } },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.fire('styledata');
    fixture.fire('styledata');
    fixture.setStyle({ sources: { b: { attribution: 'Same' } } });
    fixture.fire('styledata');

    assert.deepEqual(calls, []);
});

test('attribution becomes empty: old removed, nothing added', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { a: { attribution: 'A' } } },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.setStyle({ sources: { a: { attribution: '' } } });
    fixture.fire('styledata');

    assert.deepEqual(calls, [['remove', 'A']]);
});

test('initial custom/inline attribution already present is not duplicated on first styledata (#84)', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { a: { attribution: 'Ignored when custom' } } },
        layerOptions: { attributionControl: { customAttribution: 'Custom' } },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.fire('styledata');
    fixture.fire('styledata');

    assert.deepEqual(calls, []);
});

test('missing attribution control or _glMap does not throw or mutate attribution', function () {
    var loaded = loadPlugin().plugin;
    var layer = createLayer(loaded);
    layer.options = {};
    layer._glMap = null;
    assert.doesNotThrow(function () {
        assert.equal(layer.getAttribution(), '');
    });

    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { a: { attribution: 'A' } } },
        attributionControl: null
    });
    assert.doesNotThrow(function () {
        fixture.fire('styledata');
    });
    assert.deepEqual(calls, []);

    var calls2 = [];
    var fixture2 = createAttributionLayer({
        style: { sources: { a: { attribution: 'A' } } },
        attributionControl: {
            addAttribution: function (value) { calls2.push(['add', value]); },
            removeAttribution: function (value) { calls2.push(['remove', value]); }
        }
    });
    fixture2.layer._map.attributionControl = null;
    fixture2.setStyle({ sources: { a: { attribution: 'B' } } });
    assert.doesNotThrow(function () {
        fixture2.fire('styledata');
    });
    assert.deepEqual(calls2, []);
});

test('multiple style/source attribution changes update cleanly', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { a: { attribution: 'A' } } },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.setStyle({ sources: { a: { attribution: 'A' }, b: { attribution: 'B' } } });
    fixture.fire('styledata');
    fixture.setStyle({ sources: { b: { attribution: 'B2' }, c: { attribution: 'B2' } } });
    fixture.fire('styledata');
    fixture.setStyle({ sources: {} });
    fixture.fire('styledata');
    fixture.setStyle({ sources: { z: { attribution: 'Z' } } });
    fixture.fire('styledata');

    assert.deepEqual(calls, [
        ['remove', 'A'], ['add', 'A, B'],
        ['remove', 'A, B'], ['add', 'B2'],
        ['remove', 'B2'],
        ['add', 'Z']
    ]);
});

test('sourcedata metadata picks up TileJSON attribution when style source has no inline attribution', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { osm: { type: 'raster' } } },
        sources: { osm: {} },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.fire('styledata');
    assert.deepEqual(calls, []);

    fixture.setSource('osm', { attribution: 'OpenStreetMap contributors' });
    fixture.fire('sourcedata', { sourceDataType: 'metadata' });

    assert.deepEqual(calls, [['add', 'OpenStreetMap contributors']]);
});

test('metadata sourcedata updates changed attribution and ignores non-metadata noise', function () {
    var calls = [];
    var fixture = createAttributionLayer({
        style: { sources: { osm: { type: 'raster' } } },
        sources: { osm: { attribution: 'OpenStreetMap contributors' } },
        attributionControl: {
            addAttribution: function (value) { calls.push(['add', value]); },
            removeAttribution: function (value) { calls.push(['remove', value]); }
        }
    });

    fixture.fire('sourcedata', { sourceDataType: 'metadata' });
    assert.deepEqual(calls, []);

    fixture.setSource('osm', { attribution: 'CARTO, OpenStreetMap contributors' });
    fixture.fire('sourcedata', { sourceDataType: 'metadata' });
    assert.deepEqual(calls, [
        ['remove', 'OpenStreetMap contributors'],
        ['add', 'CARTO, OpenStreetMap contributors']
    ]);

    fixture.fire('sourcedata', { sourceDataType: 'content' });
    fixture.fire('sourcedata', { sourceDataType: 'visibility' });
    assert.deepEqual(calls, [
        ['remove', 'OpenStreetMap contributors'],
        ['add', 'CARTO, OpenStreetMap contributors']
    ]);
});
