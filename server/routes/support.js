const express = require("express");
const db = require("../database");
const { autenticarToken } = require("./auth");

const router = express.Router();

function exigirAdmin(req, res, next) {
    const role = (req.user && req.user.role) || (req.usuario && req.usuario.role);
    if (role !== "admin") {
        return res.status(403).json({
            ok: false,
            error: "Administrator access required"
        });
    }
    next();
}

function getUserId(req) {
    return (req.user && (req.user.userId || req.user.id)) || (req.usuario && req.usuario.id);
}

/* ============================================================
   CLIENT ENDPOINTS
============================================================ */

// Obtener historial de chat de soporte del cliente autenticado
router.get("/messages", autenticarToken, async (req, res) => {
    try {
        const userId = getUserId(req);
        const markRead = req.query.markRead === "1" || req.query.markRead === "true";

        if (markRead) {
            await db.prepare(`
                UPDATE support_messages
                SET read_by_client = 1
                WHERE user_id = ? AND sender_role = 'admin' AND read_by_client = 0
            `).run(userId);
        }

        const messages = await db.prepare(`
            SELECT id, user_id, sender_role, sender_name, message, read_by_admin, read_by_client, created_at
            FROM support_messages
            WHERE user_id = ?
            ORDER BY id ASC
        `).all(userId);

        const unreadRow = await db.prepare(`
            SELECT COUNT(*) AS count
            FROM support_messages
            WHERE user_id = ? AND sender_role = 'admin' AND read_by_client = 0
        `).get(userId);

        res.json({
            ok: true,
            messages,
            unreadCount: Number((unreadRow && unreadRow.count) || 0)
        });
    } catch (error) {
        console.error("GET /support/messages error:", error);
        res.status(500).json({ ok: false, error: "Error interno del servidor" });
    }
});

// Enviar mensaje de soporte desde el cliente autenticado
router.post("/messages", autenticarToken, async (req, res) => {
    try {
        const userId = getUserId(req);
        const rawMessage = typeof req.body.message === "string" ? req.body.message.trim() : "";

        if (!rawMessage) {
            return res.status(400).json({ ok: false, error: "Escribe un mensaje para enviar." });
        }

        if (rawMessage.length > 2000) {
            return res.status(400).json({ ok: false, error: "El mensaje no puede superar los 2000 caracteres." });
        }

        const senderName = (req.usuario && req.usuario.name) || "Cliente";

        const result = await db.prepare(`
            INSERT INTO support_messages (user_id, sender_role, sender_name, message, read_by_admin, read_by_client)
            VALUES (?, 'client', ?, ?, 0, 1)
        `).run(userId, senderName, rawMessage);

        const created = await db.prepare(`
            SELECT id, user_id, sender_role, sender_name, message, read_by_admin, read_by_client, created_at
            FROM support_messages
            WHERE id = ?
        `).get(result.lastInsertRowid);

        res.status(201).json({ ok: true, message: created });
    } catch (error) {
        console.error("POST /support/messages error:", error);
        res.status(500).json({ ok: false, error: "Error interno del servidor" });
    }
});

/* ============================================================
   ADMIN ENDPOINTS
============================================================ */

// Listar conversaciones de soporte con conteo de no leídos
router.get("/admin/threads", autenticarToken, exigirAdmin, async (req, res) => {
    try {
        const threads = await db.prepare(`
            SELECT
                u.id AS user_id,
                u.name,
                u.email,
                u.phone,
                u.phone_e164,
                COUNT(m.id) AS total_messages,
                SUM(CASE WHEN m.sender_role = 'client' AND m.read_by_admin = 0 THEN 1 ELSE 0 END) AS unread_count,
                MAX(m.id) AS last_message_id
            FROM users u
            INNER JOIN support_messages m ON m.user_id = u.id
            GROUP BY u.id, u.name, u.email, u.phone, u.phone_e164
            ORDER BY last_message_id DESC
        `).all();

        const enriched = [];
        for (const t of threads) {
            const lastMsg = t.last_message_id
                ? await db.prepare("SELECT message, sender_role, created_at FROM support_messages WHERE id = ?").get(t.last_message_id)
                : null;
            enriched.push({
                user_id: t.user_id,
                name: t.name,
                email: t.email,
                phone: t.phone_e164 || t.phone || null,
                total_messages: Number(t.total_messages || 0),
                unread_count: Number(t.unread_count || 0),
                last_message: lastMsg ? lastMsg.message : "",
                last_sender_role: lastMsg ? lastMsg.sender_role : null,
                last_message_at: lastMsg ? lastMsg.created_at : null
            });
        }

        const totalUnread = enriched.reduce((sum, item) => sum + item.unread_count, 0);
        res.json({ ok: true, threads: enriched, totalUnread });
    } catch (error) {
        console.error("GET /support/admin/threads error:", error);
        res.status(500).json({ ok: false, error: "Error interno del servidor" });
    }
});

// Obtener mensajes de un cliente y marcarlos como leídos por el administrador
router.get("/admin/users/:userId/messages", autenticarToken, exigirAdmin, async (req, res) => {
    try {
        const targetUserId = Number(req.params.userId);
        if (!targetUserId) {
            return res.status(400).json({ ok: false, error: "Usuario inválido" });
        }

        await db.prepare(`
            UPDATE support_messages
            SET read_by_admin = 1
            WHERE user_id = ? AND sender_role = 'client' AND read_by_admin = 0
        `).run(targetUserId);

        const messages = await db.prepare(`
            SELECT id, user_id, sender_role, sender_name, message, read_by_admin, read_by_client, created_at
            FROM support_messages
            WHERE user_id = ?
            ORDER BY id ASC
        `).all(targetUserId);

        res.json({ ok: true, messages });
    } catch (error) {
        console.error("GET /support/admin/users/:userId/messages error:", error);
        res.status(500).json({ ok: false, error: "Error interno del servidor" });
    }
});

// Responder a un cliente desde el panel administrativo
router.post("/admin/users/:userId/messages", autenticarToken, exigirAdmin, async (req, res) => {
    try {
        const targetUserId = Number(req.params.userId);
        const rawMessage = typeof req.body.message === "string" ? req.body.message.trim() : "";

        if (!targetUserId || !rawMessage) {
            return res.status(400).json({ ok: false, error: "Destinatario y mensaje son obligatorios." });
        }

        if (rawMessage.length > 2000) {
            return res.status(400).json({ ok: false, error: "El mensaje no puede superar los 2000 caracteres." });
        }

        const targetUser = await db.prepare("SELECT id, name FROM users WHERE id = ?").get(targetUserId);
        if (!targetUser) {
            return res.status(404).json({ ok: false, error: "Cliente no encontrado" });
        }

        const adminName = "Asesor VeraTransfers";

        const result = await db.prepare(`
            INSERT INTO support_messages (user_id, sender_role, sender_name, message, read_by_admin, read_by_client)
            VALUES (?, 'admin', ?, ?, 1, 0)
        `).run(targetUserId, adminName, rawMessage);

        // También generar notificación in-app para alertar al cliente
        try {
            const preview = rawMessage.length > 120 ? rawMessage.slice(0, 117) + "..." : rawMessage;
            await db.prepare(`
                INSERT INTO notifications (user_id, type, title, message)
                VALUES (?, 'info', 'Nuevo mensaje de Soporte VeraTransfers', ?)
            `).run(targetUserId, preview);
        } catch (ne) {
            console.error("Support notification insert warning:", ne.message);
        }

        const created = await db.prepare(`
            SELECT id, user_id, sender_role, sender_name, message, read_by_admin, read_by_client, created_at
            FROM support_messages
            WHERE id = ?
        `).get(result.lastInsertRowid);

        res.status(201).json({ ok: true, message: created });
    } catch (error) {
        console.error("POST /support/admin/users/:userId/messages error:", error);
        res.status(500).json({ ok: false, error: "Error interno del servidor" });
    }
});

module.exports = router;
