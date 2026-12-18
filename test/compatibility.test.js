var assert = require('node:assert/strict');
var fs = require('node:fs');
var test = require('node:test');
var vm = require('node:vm');

// A fresh Leaflet 1 for each plugin, so that changes one test makes to it don't reach the others
function loadLeaflet1() {
    var module = { exports: {} };
    var context = {
        exports: module.exports,
        module: module,
        // Leaflet 1 reads these browser globals while it loads
        devicePixelRatio: 1,
        navigator: { userAgent: '', platform: '' },
        document: {
            documentElement: { style: {} },
            createElement: function () {
                return {};
            }
        }
    };
    context.window = context;
    vm.runInNewContext(fs.readFileSync(require.resolve('leaflet'), 'utf8'), context);
    return module.exports;
}

// The leaflet-2 dev dependency is an npm alias of leaflet@2
function loadLeaflet2() {
    return import('leaflet-2');
}

function loadPlugin(maplibregl, leaflet) {
    leaflet = leaflet || loadLeaflet1();
    maplibregl = maplibregl || {};
    var module = { exports: {} };
    var filename = require.resolve('@maplibre/maplibre-gl-leaflet/leaflet-maplibre-gl');
    var context = {
        exports: module.exports,
        module: module,
        require: function (name) {
            if (name === 'leaflet') {
                return leaflet;
            }
            assert.equal(name, 'maplibre-gl');
            return maplibregl;
        }
    };

    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context);

    return {
        leaflet: leaflet,
        plugin: module.exports,
        context: context
    };
}

[
    { name: 'Leaflet 1', load: loadLeaflet1 },
    { name: 'Leaflet 2', load: loadLeaflet2 }
].forEach(function (leafletVersion) {
    test('creates a layer with the default and given options on ' + leafletVersion.name, async function () {
        var plugin = loadPlugin(null, await leafletVersion.load()).plugin;

        var layer = new plugin.MaplibreGL({ padding: 0.2 });

        assert.equal(layer.options.padding, 0.2);
        assert.equal(layer.options.updateInterval, 32);
        assert.equal(layer.options.pane, 'tilePane');
        assert.equal(typeof layer._throttledUpdate, 'function');
    });

    test('keeps the L.Layer defaults unchanged on ' + leafletVersion.name, async function () {
        var leaflet = await leafletVersion.load();
        loadPlugin(null, leaflet);

        // Leaflet 2 keeps class defaults in defaultOptions, Leaflet 1 on the prototype
        var layerDefaults = leaflet.Layer.defaultOptions || leaflet.Layer.prototype.options;
        assert.equal(layerDefaults.pane, 'overlayPane');
        assert.equal(layerDefaults.padding, undefined);
    });
});

test('supports subclasses made with Leaflet 1 extend()', function () {
    var plugin = loadPlugin().plugin;
    var Subclass = plugin.MaplibreGL.extend({
        options: { padding: 0.3 },
        initialize: function (options) {
            plugin.MaplibreGL.prototype.initialize.call(this, options);
            this.initialized = true;
        }
    });

    var layer = new Subclass({ updateInterval: 64 });

    assert.ok(layer instanceof plugin.MaplibreGL);
    assert.ok(layer.initialized);
    assert.equal(layer.options.padding, 0.3);
    assert.equal(layer.options.updateInterval, 64);
    assert.equal(layer.options.pane, 'tilePane');
    assert.equal(typeof layer._throttledUpdate, 'function');
});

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
        _canvas: { classList: { add: function () {} } }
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
    loaded.context.requestAnimationFrame = function (fn) { frames.push(fn); };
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

test('moves the canvas by whole pixels when Leaflet 2 returns fractional ones', function () {
    var loaded = loadPlugin();
    var resizing = createResizingLayer(loaded);
    var canvasOffset;
    loaded.leaflet.DomUtil.setTransform = function (el, offset) {
        canvasOffset = offset;
    };
    resizing.layer._map.latLngToContainerPoint = function () {
        return { x: 10.4, y: 20.6 };
    };

    resizing.layer._resize();
    resizing.frames[0]();

    assert.equal(canvasOffset.x, 10);
    assert.equal(canvasOffset.y, 21);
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
