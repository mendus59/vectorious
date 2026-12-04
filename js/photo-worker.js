/* Holds the photo's full-resolution pixels off the main thread and does the
   heavy work (chart measurement, straightening, color correction). */
importScripts('photo.js');

var handle = self.VectoriousPhoto.createHost();
self.onmessage = function (e) {
  var msg = e.data, last = 0;
  try {
    var result = handle(msg, function (fraction) {
      var t = Date.now();
      if (t - last > 80) { last = t; self.postMessage({ id: msg.id, type: 'progress', fraction: fraction }); }
    });
    var transfer = result.transfer || [];
    delete result.transfer;
    self.postMessage({ id: msg.id, type: 'done', result: result }, transfer);
  } catch (err) {
    self.postMessage({ id: msg.id, type: 'error', message: String(err && err.message || err) });
  }
};
