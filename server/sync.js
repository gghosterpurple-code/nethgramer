'use strict';

const { gzip } = require('node:zlib');
const { createHash } = require('node:crypto');

// Старые приложения получают текст. Новые умеют читать отдельные gzip-кадры.
// Пока сжимается большой пакет, мелкие события ждут его, сохраняя порядок.
function sendJson(socket, obj, write) {
  if (!socket || socket.destroyed || !socket.writable) return;
  if (socket.compact && obj.type === 'new_message_notify') return;
  const data = Buffer.from(JSON.stringify(obj));
  if (!socket.gzipFrames || (!socket.sendQueue && data.length < 1024)) {
    write(socket, data, 0x81);
    return;
  }
  if (socket.sendQueue) {
    // Медленное соединение не должно удерживать неограниченную очередь в памяти.
    if (socket.queuedBytes + data.length > 16 * 1024 * 1024) return socket.destroy();
    socket.queuedBytes += data.length;
    socket.sendQueue.push(data);
    return;
  }
  const queue = socket.sendQueue = [];
  socket.queuedBytes = 0;
  function compress(buf) {
    gzip(buf, { level: 3 }, (err, packed) => {
      if (socket.destroyed || !socket.writable) {
        socket.sendQueue = null;
        return;
      }
      if (!err && packed.length < buf.length) write(socket, packed, 0x82);
      else write(socket, buf, 0x81);
      while (queue.length) {
        const next = queue.shift();
        socket.queuedBytes -= next.length;
        if (next.length >= 1024) return compress(next);
        write(socket, next, 0x81);
      }
      socket.sendQueue = null;
    });
  }
  compress(data);
}

// Курсор привязан к сообщению, поэтому новые сообщения не сдвигают границу страницы.
function historyPage(list, request) {
  const index = request.beforeId ? list.findIndex(m => m.id === request.beforeId) : -1;
  const end = index < 0 ? list.length : index;
  const start = Math.max(0, end - 50);
  const messages = list.slice(start, end);
  const beforeId = start > 0 ? messages[0].id : null;
  if (index >= 0) return { messages, beforeId, older:true };
  // Проверяем содержимое, включая правки и реакции, а не только ID последней записи.
  const tag = createHash('sha256').update(JSON.stringify([beforeId, messages])).digest('base64url').slice(0, 22);
  if (tag === request.tag) return { unchanged:true };
  return { messages, beforeId, tag, ...(request.beforeId ? { resetCursor:true } : {}) };
}

module.exports = { sendJson, historyPage };
