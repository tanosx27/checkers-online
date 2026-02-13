const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== ХРАНИЛИЩЕ КОМНАТ ==========
const rooms = {};
const activeUsers = new Set();

function generateRoomId() {
    return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function createInitialBoard() {
    const board = Array(8).fill().map(() => Array(8).fill(0));
    for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 8; c++) {
            if ((r + c) % 2 === 1) board[r][c] = 3;
        }
    }
    for (let r = 5; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
            if ((r + c) % 2 === 1) board[r][c] = 1;
        }
    }
    return board;
}

// Отправка списка комнат всем
function broadcastRooms() {
    const availableRooms = Object.values(rooms)
        .filter(room => room.status === 'waiting')
        .map(room => ({
            id: room.id,
            name: room.name || room.id,
            hostName: room.hostName || 'Аноним',
            playersCount: room.players.length
        }));
    
    io.emit('roomsList', availableRooms);
    io.emit('stats', {
        activePlayers: activeUsers.size,
        activeRooms: Object.keys(rooms).length
    });
}

io.on('connection', (socket) => {
    console.log(`\n🔵 ИГРОК ПОДКЛЮЧИЛСЯ: ${socket.id}`);
    activeUsers.add(socket.id);
    socket.nickname = 'Аноним';
    
    // Отправляем приветствие
    socket.emit('welcome', {
        message: 'Добро пожаловать в шашки!',
        id: socket.id
    });
    
    // Сохраняем никнейм игрока
    socket.on('setNickname', (nickname) => {
        socket.nickname = nickname?.trim() || 'Аноним';
        console.log(`   👤 Никнейм: ${socket.nickname}`);
    });
    
    broadcastRooms();

    // ===== СОЗДАТЬ КОМНАТУ =====
    socket.on('createRoom', (data) => {
        const roomId = generateRoomId();
        const roomName = data?.roomName || `${socket.nickname}srv`;
        
        console.log(`🏠 СОЗДАНИЕ КОМНАТЫ: ${roomId} (${roomName}) от ${socket.nickname}`);
        
        rooms[roomId] = {
            id: roomId,
            name: roomName,
            host: socket.id,
            hostName: socket.nickname,
            players: [socket.id],
            board: createInitialBoard(),
            turn: true,
            whitePlayer: socket.id,
            blackPlayer: null,
            status: 'waiting',
            createdAt: Date.now()
        };
        
        socket.join(roomId);
        
        socket.emit('roomCreated', {
            roomId: roomId,
            roomName: roomName,
            message: 'Комната создана!'
        });
        
        broadcastRooms();
    });

    // ===== ПРИСОЕДИНИТЬСЯ К КОМНАТЕ =====
    socket.on('joinRoom', (roomId) => {
        roomId = roomId.toUpperCase().trim();
        console.log(`🔍 ПРИСОЕДИНЕНИЕ: ${socket.nickname} -> ${roomId}`);
        
        const room = rooms[roomId];
        
        if (!room) {
            socket.emit('joinError', 'Комната не найдена');
            return;
        }
        
        if (room.status !== 'waiting') {
            socket.emit('joinError', 'Игра уже началась');
            return;
        }
        
        if (room.players.length >= 2) {
            socket.emit('joinError', 'Комната заполнена');
            return;
        }
        
        // Присоединяемся
        room.players.push(socket.id);
        room.blackPlayer = socket.id;
        room.status = 'playing';
        
        socket.join(roomId);
        
        console.log(`   ✅ ИГРОК ПРИСОЕДИНИЛСЯ: ${roomId}`);
        console.log(`   🎮 Белый: ${room.hostName}, Чёрный: ${socket.nickname}`);
        
        // Отправляем старт белому игроку
        io.to(room.whitePlayer).emit('gameStart', {
            roomId: roomId,
            roomName: room.name,
            board: room.board,
            turn: 'white',
            yourColor: 'white',
            opponentName: socket.nickname
        });
        
        // Отправляем старт чёрному игроку
        io.to(room.blackPlayer).emit('gameStart', {
            roomId: roomId,
            roomName: room.name,
            board: room.board,
            turn: 'white',
            yourColor: 'black',
            opponentName: room.hostName
        });
        
        // Отправляем цвета отдельно
        io.to(room.whitePlayer).emit('yourColor', 'white');
        io.to(room.blackPlayer).emit('yourColor', 'black');
        
        broadcastRooms();
    });

    // ===== ПОЛУЧИТЬ КОМНАТЫ =====
    socket.on('getRooms', () => {
        broadcastRooms();
    });

    // ===== СДЕЛАТЬ ХОД =====
    socket.on('makeMove', (data) => {
        let foundRoom = null;
        let roomId = null;
        
        for (const [id, room] of Object.entries(rooms)) {
            if (room.players.includes(socket.id)) {
                foundRoom = room;
                roomId = id;
                break;
            }
        }
        
        if (!foundRoom || foundRoom.status !== 'playing') return;
        
        const isWhiteTurn = foundRoom.turn;
        const isWhitePlayer = (socket.id === foundRoom.whitePlayer);
        
        if ((isWhiteTurn && !isWhitePlayer) || (!isWhiteTurn && isWhitePlayer)) {
            socket.emit('error', 'Сейчас не ваш ход');
            return;
        }
        
        foundRoom.board = data.board;
        foundRoom.turn = !foundRoom.turn;
        
        socket.to(roomId).emit('opponentMove', {
            board: foundRoom.board,
            turn: foundRoom.turn ? 'white' : 'black'
        });
        
        socket.emit('moveAccepted', {
            board: foundRoom.board,
            turn: foundRoom.turn ? 'white' : 'black'
        });
    });

    // ===== ПОБЕДА =====
    socket.on('victory', (data) => {
        for (const [id, room] of Object.entries(rooms)) {
            if (room.players.includes(socket.id)) {
                room.status = 'finished';
                io.to(id).emit('gameOver', { 
                    winner: data.winner,
                    message: `${data.winner === 'white' ? 'Белые' : 'Чёрные'} победили!`
                });
                
                setTimeout(() => {
                    delete rooms[id];
                    broadcastRooms();
                }, 5000);
                break;
            }
        }
    });

    // ===== ПОКИНУТЬ КОМНАТУ =====
    socket.on('leaveRoom', () => {
        for (const [id, room] of Object.entries(rooms)) {
            if (room.players.includes(socket.id)) {
                if (room.status === 'waiting') {
                    delete rooms[id];
                    console.log(`   🧹 Комната ${id} удалена (хозяин ушёл)`);
                } else {
                    socket.to(id).emit('opponentDisconnected');
                    delete rooms[id];
                    console.log(`   🧹 Комната ${id} удалена (игрок ушёл)`);
                }
                socket.leave(id);
                break;
            }
        }
        broadcastRooms();
    });

    // ===== ОТКЛЮЧЕНИЕ =====
    socket.on('disconnect', () => {
        console.log(`🔴 ИГРОК ОТКЛЮЧИЛСЯ: ${socket.nickname || socket.id}`);
        activeUsers.delete(socket.id);
        
        for (const [id, room] of Object.entries(rooms)) {
            if (room.players.includes(socket.id)) {
                if (room.status === 'waiting') {
                    delete rooms[id];
                    console.log(`   🧹 Комната ${id} удалена`);
                } else {
                    socket.to(id).emit('opponentDisconnected');
                    delete rooms[id];
                    console.log(`   🧹 Комната ${id} удалена`);
                }
                break;
            }
        }
        
        broadcastRooms();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 ================================`);
    console.log(`🚀 СЕРВЕР ЗАПУЩЕН НА ПОРТУ ${PORT}`);
    console.log(`🚀 Локальный доступ: http://localhost:${PORT}`);
    console.log(`🚀 Глобальный доступ: https://your-app.onrender.com`);
    console.log(`🚀 ================================\n`);
});