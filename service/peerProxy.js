const { WebSocketServer, WebSocket } = require('ws');
const { randomUUID } = require('node:crypto');
const DB = require('./database.js');

function createPeerProxy(httpServer) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16384,
  });

  // Authenticate WebSocket connections
  httpServer.on('upgrade', async (request, socket, head) => {
    function reject(status) {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    }

    try {
      if (request.url.split('?')[0] !== '/ws') {
        return reject('404 Not Found');
      }

      // Prevent connections from unrelated websites
      const origin = new URL(request.headers.origin);

      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.host !== request.headers.host
      ) {
        return reject('403 Forbidden');
      }

      const cookie = request.headers.cookie || '';

      const token = cookie
        .split(';')
        .map((item) => item.trim())
        .find((item) => item.startsWith('token='))
        ?.slice(6);

      const user = await DB.getUserByToken(token);

      if (!user) {
        return reject('401 Unauthorized');
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        ws.userId = user.id;
        ws.token = token;

        wss.emit('connection', ws, request);
      });
    } catch {
      socket.destroy();
    }
  });

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  // Send messages only to the correct authenticated user
  async function broadcast(userId, data) {
    for (const client of wss.clients) {
      if (
        client.userId === userId &&
        client.readyState === WebSocket.OPEN
      ) {
        const user = await DB.getUserByToken(client.token);

        if (user?.id === userId) {
          send(client, data);
        } else {
          client.close(1008, 'Session expired');
        }
      }
    }
  }

  wss.on('connection', (ws) => {
    console.log('WebSocket client connected');

    ws.isAlive = true;

    ws.on('error', () => {
      console.error('WebSocket connection error');
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    send(ws, { type: 'connected' });

    // Receive messages from the frontend
    ws.on('message', async (rawData) => {
      try {
        const user = await DB.getUserByToken(ws.token);

        if (!user || user.id !== ws.userId) {
          ws.close(1008, 'Session expired');
          return;
        }

        const data = JSON.parse(rawData.toString());

        if (data.type !== 'message') {
          return;
        }

        const sitter = await DB.getSitter(data.sitterId);

        if (
          !sitter ||
          typeof data.text !== 'string' ||
          !data.text.trim() ||
          data.text.length > 2000
        ) {
          send(ws, {
            type: 'error',
            text: 'Invalid message',
          });
          return;
        }

        const message = {
          id: randomUUID(),
          userId: user.id,
          sitterId: sitter.id,
          sitterName: sitter.name,
          sender: 'You',
          text: data.text.trim(),
          time: new Date().toISOString(),
        };

        // Persist the message in MongoDB
        await DB.addMessage(message);

        // Send the message to connected clients
        await broadcast(user.id, {
          type: 'message',
          message,
        });

        // Simulated babysitter reply
        setTimeout(async () => {
          try {
            const reply = {
              id: randomUUID(),
              userId: user.id,
              sitterId: sitter.id,
              sitterName: sitter.name,
              sender: sitter.name,
              text: 'Thanks for your message! I will get back to you soon.',
              time: new Date().toISOString(),
            };

            await DB.addMessage(reply);

            await broadcast(user.id, {
              type: 'message',
              message: reply,
            });
          } catch {
            console.error('Unable to save reply');
          }
        }, 5000);
      } catch {
        send(ws, {
          type: 'error',
          text: 'Unable to process message',
        });
      }
    });

    ws.on('close', () => {
      console.log('WebSocket client disconnected');
    });
  });

  // Ping/pong heartbeat
  const interval = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }

      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);

  wss.on('close', () => {
    clearInterval(interval);
  });

  return { broadcast };
}

module.exports = createPeerProxy;