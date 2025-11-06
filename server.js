const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http);
const path = require('path');
const sqlite3 = require('sqlite3').verbose(); 
const multer = require('multer'); 
const fs = require('fs'); 

// --- VARIÁVEIS DE CONFIGURAÇÃO ---
const DB_FILE = 'chat.db'; 
const rooms = ['Sala 1', 'Sala 2', 'Sala 3']; 

// NOVO: Configuração de Uploads
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR);
}

// Configuração do Multer
const upload = multer({ 
    dest: UPLOADS_DIR,
    // REMOVIDO: fileFilter (para aceitar qualquer tipo de imagem que o navegador enviar)
    limits: { 
        // Aumentando limite para 20MB
        fileSize: 20 * 1024 * 1024 
    } 
});

// --- CONFIGURAÇÃO DO BANCO DE DADOS ---
const db = new sqlite3.Database(DB_FILE, (err) => {
    if (err) {
        console.error('Erro ao abrir o banco de dados:', err.message);
    } else {
        console.log('Conectado ao banco de dados SQLite.');
        db.run(`
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room TEXT NOT NULL,
                senderName TEXT NOT NULL,
                senderAvatar TEXT,
                message TEXT NOT NULL,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `, (err) => {
            if (err) {
                console.error('Erro ao criar tabela de mensagens:', err.message);
            }
        });
    }
});

// --- CONFIGURAÇÃO DO EXPRESS ---

// ESSENCIAL: Manter o limite alto para o Express (50MB) para evitar o PayloadTooLargeError
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true })); 

app.use(express.static(path.join(__dirname, 'public')));
// Permite acesso aos arquivos de upload
app.use('/uploads', express.static(UPLOADS_DIR)); 

// Middleware para servir o index.html
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Endpoint para retornar as salas disponíveis
app.get('/rooms', (req, res) => {
    res.json(rooms);
});

// Endpoint para upload de avatar
app.post('/upload/avatar', (req, res, next) => {
    upload.single('avatarFile')(req, res, function (err) {
        if (err instanceof multer.MulterError) {
             // Tratamento específico de erro do Multer (ex: LIMITE DE TAMANHO)
             if (err.code === 'LIMIT_FILE_SIZE') {
                 return res.status(400).json({ error: 'O arquivo de imagem é muito grande. O limite máximo é de 20MB.' });
             }
             // Outros erros do Multer
             return res.status(400).json({ error: 'Erro no upload: ' + err.message });
        } else if (err) {
             // Outros erros (ex: I/O, FS)
             return res.status(500).json({ error: 'Falha interna do servidor.' });
        }
        next();
    });
}, (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo de imagem foi enviado.' });
    }

    const file = req.file;
    const ext = path.extname(file.originalname);
    const newFileName = file.filename + ext;
    const newPath = path.join(UPLOADS_DIR, newFileName);

    try {
        // Renomeia o arquivo temporário para incluir a extensão original
        fs.renameSync(file.path, newPath);
        
        // Retorna o caminho público do arquivo
        const publicUrl = `/uploads/${newFileName}`;
        res.json({ avatarUrl: publicUrl });

    } catch (error) {
        console.error('Erro ao renomear ou salvar arquivo:', error);
        // Tenta remover o arquivo temporário se a renomeação falhar
        fs.unlink(file.path, () => {}); 
        return res.status(500).json({ error: 'Falha ao processar a imagem.' });
    }
});

// --- 2. LÓGICA DO SOCKET.IO ---

// Armazena usuários conectados
const usersOnline = {}; 

// --- FUNÇÕES AUXILIARES ---

function emitOnlineUsers() {
    const publicUsers = Object.values(usersOnline).map(u => ({
        socketId: Object.keys(usersOnline).find(key => usersOnline[key].nome === u.nome),
        nome: u.nome,
        avatar: u.avatar,
        currentRoom: u.currentRoom
    }));
    io.emit('online users', publicUsers);
}

function loadHistory(room, callback) {
    const query = 'SELECT senderName, senderAvatar, message, timestamp FROM messages WHERE room = ? ORDER BY timestamp ASC LIMIT 50';
    db.all(query, [room], (err, rows) => {
        if (err) {
            console.error('Erro ao carregar histórico:', err.message);
            callback([]);
        } else {
            callback(rows);
        }
    });
}

// Middleware de autenticação do Socket.IO (Autenticação simples por Nome/Avatar)
io.use((socket, next) => {
    const { nome, avatar } = socket.handshake.auth;

    if (!nome) {
        return next(new Error('Nome de usuário é obrigatório.'));
    }

    // Adiciona dados do usuário ao objeto socket
    socket.userData = {
        id: socket.id, 
        nome: nome,
        avatar: avatar || `https://api.dicebear.com/9.x/thumbs/svg?seed=${encodeURIComponent(nome)}`
    };
    next();
});

// ------------------------------------
// 3. EVENTOS DE CONEXÃO E CHAT
// ------------------------------------
io.on('connection', (socket) => {
    const user = socket.userData;

    // 3.1 ENTRADA INICIAL
    // ----------------------
    user.currentRoom = rooms[0];
    socket.join(user.currentRoom);
    usersOnline[socket.id] = user;

    console.log(`Usuário conectado: ${user.nome} (ID: ${user.id}) na sala: ${user.currentRoom}`);

    loadHistory(user.currentRoom, (history) => {
        socket.emit('load messages', history);
        emitOnlineUsers();
    });
    
    socket.to(user.currentRoom).emit('system message', `${user.nome} entrou na sala.`);


    // 3.2 TROCA DE SALA
    // ----------------------
    socket.on('switch room', (newRoom) => {
        if (!rooms.includes(newRoom) || newRoom === user.currentRoom) {
            return;
        }

        socket.to(user.currentRoom).emit('system message', `${user.nome} saiu da sala.`);
        
        socket.leave(user.currentRoom);

        user.currentRoom = newRoom;
        socket.join(newRoom);
        usersOnline[socket.id] = user; 

        socket.to(newRoom).emit('system message', `${user.nome} entrou na sala.`);

        loadHistory(newRoom, (history) => {
            socket.emit('load messages', history);
            emitOnlineUsers();
        });
        
        console.log(`Usuário ${user.nome} trocou para a sala: ${newRoom}`);
    });


    // 3.3 MENSAGENS PÚBLICAS
    // ----------------------
    socket.on('chat message', (data) => {
        const sender = usersOnline[socket.id];
        if (!sender || !data.mensagem) return;

        const msgData = {
            senderName: sender.nome,
            senderAvatar: sender.avatar,
            message: data.mensagem,
            room: sender.currentRoom,
        };
        
        io.to(sender.currentRoom).emit('chat message', msgData);

        // Salvar mensagem no banco de dados
        const saveQuery = 'INSERT INTO messages (room, senderName, senderAvatar, message) VALUES (?, ?, ?, ?)';
        db.run(saveQuery, [sender.currentRoom, sender.nome, sender.avatar, data.mensagem], function(err) {
            if (err) {
                console.error('Erro ao salvar mensagem:', err.message);
            }
        });
    });


    // 3.4 MENSAGENS PRIVADAS
    // ----------------------
    socket.on('private message', (data) => {
        const sender = usersOnline[socket.id];
        if (!sender || !data.recipientSocketId || !data.mensagem) return;

        const recipientSocket = io.sockets.sockets.get(data.recipientSocketId);
        if (!recipientSocket) {
             socket.emit('system message', `Usuário ${data.recipientName} não está mais online.`);
             return;
        }

        const msgData = {
            senderName: sender.nome,
            senderAvatar: sender.avatar, // O avatar é passado aqui
            message: data.mensagem,
            isPrivate: 1, 
            recipientName: data.recipientName,
        };
        
        socket.emit('private message', {...msgData, recipientName: data.recipientName });
        
        recipientSocket.emit('private message', {...msgData, recipientName: sender.nome });
    });
    
    // ------------------------------------
    // 3.5 DESCONEXÃO
    // ------------------------------------
    socket.on('disconnect', () => {
        const user = usersOnline[socket.id];
        if (user) {
            console.log(`Usuário desconectado: ${user.nome}`);
            socket.to(user.currentRoom).emit('system message', `${user.nome} saiu da sala.`);
            delete usersOnline[socket.id];
            emitOnlineUsers();
        }
    });

});

// --- 4. INICIALIZAÇÃO DO SERVIDOR ---
const PORT = process.env.PORT || 3000;
http.listen(PORT, () => {
    console.log(`Servidor rodando em http://localhost:${PORT}`);
});

// Fechamento seguro do banco de dados 
process.on('SIGINT', () => {
    db.close((err) => {
        if (err) {
            console.error(err.message);
        }
        console.log('Conexão com o banco de dados fechada.');
        process.exit(0);
    });
});