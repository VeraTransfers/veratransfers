const crypto = require("crypto");
const express = require("express");
const jwt = require("jsonwebtoken");

const DIRECTORY_API_URL = (
    process.env.COPART_RECEIVER_API_URL ||
    process.env.DEMO_DIRECTORY_API_URL ||
    process.env.COPART_DEMO_RECEIVER_URL ||
    (process.env.VERCEL ? "https://copart-batalla-de-hinchadas.vercel.app" : "http://127.0.0.1:4100")
).replace(/\/+$/, "");
const DEMO_BRIDGE_SECRET = process.env.DEMO_BRIDGE_SECRET || "DEMO-LOCAL-BRIDGE-KEY-2026";
const DEMO_ENV_NOTICE = "ENTORNO DEMO / SIMULACIÓN — FONDOS FICTICIOS DE PRUEBA SIN VALOR MONETARIO REAL";

const db = require("../database");
const {
    getAccount,
    getAccountByNumber,
    creditTestFunds,
    transferBetweenAccounts,
    allocateGuarantee,
    simulateCreditPayment,
    simulateCreditPurchase
} = require("../financial");

const router = express.Router();

const JWT_SECRET =
    process.env.JWT_SECRET ||
    "veratransfers-development-secret-change-before-production";

function authenticate(req, res, next) {
    try {
        const header = req.headers.authorization || "";

        if (!header.startsWith("Bearer ")) {
            return res.status(401).json({
                ok: false,
                error: "AUTH_REQUIRED"
            });
        }

        const token = header.substring(7);
        const decoded = jwt.verify(token, JWT_SECRET);

        req.user = decoded;

        next();
    } catch (error) {
        return res.status(401).json({
            ok: false,
            error: "INVALID_TOKEN"
        });
    }
}

function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== "admin") {
        return res.status(403).json({
            ok: false,
            error: "ADMIN_REQUIRED"
        });
    }

    next();
}

// ============================================================
// CUENTA DEL USUARIO
// ============================================================

router.get("/account", authenticate, async (req, res) => {
    try {
        const account = await db.prepare(`
            SELECT
                a.id,
                a.account_number,
                a.balance_cents,
                a.available_balance_cents,
                a.pending_balance_cents,
                a.guarantee_balance_cents,
                a.currency,
                a.status,
                a.alert_mode,
                a.created_at,
                a.updated_at
            FROM accounts a
            WHERE a.user_id = ?
        `).get(req.user.userId);
        
        const card = await db.prepare(`
            SELECT credit_limit_cents, credit_used_cents
            FROM cards
            WHERE user_id = ?
        `).get(req.user.userId);

        const user = await db.prepare(`
            SELECT
                id,
                name,
                email,
                role,
                phone,
                address,
                city,
                state_province,
                country,
                document,
                date_of_birth
            FROM users
            WHERE id = ?
        `).get(req.user.userId);

        if (!account) {
            return res.status(404).json({
                ok: false,
                error: "ACCOUNT_NOT_FOUND"
            });
        }

        res.json({
            ok: true,
            user: user ? {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role,
                phone: user.phone,
                address: user.address,
                city: user.city,
                state_province: user.state_province,
                country: user.country,
                document: user.document,
                date_of_birth: user.date_of_birth
            } : null,
            account: {
                id: account.id,
                account_number: account.account_number,
                balance: account.balance_cents / 100,
                available_balance: account.available_balance_cents / 100,
                pending_balance: account.pending_balance_cents / 100,
                guarantee_balance: (account.guarantee_balance_cents || 0) / 100,
                currency: account.currency,
                status: account.status,
                alert_mode: account.alert_mode || "retention",
                created_at: account.created_at,
                updated_at: account.updated_at
            },
            credit: card ? {
                limit: card.credit_limit_cents / 100,
                used: card.credit_used_cents / 100,
                available: (card.credit_limit_cents - card.credit_used_cents) / 100
            } : null
        });

    } catch (error) {
        console.error("GET /finance/account:", error);

        res.status(500).json({
            ok: false,
            error: "INTERNAL_ERROR"
        });
    }
});

// ============================================================
// MOVIMIENTOS / LEDGER
// ============================================================

router.get("/movements", authenticate, async (req, res) => {
    try {
        const account = await db.prepare(`
            SELECT id
            FROM accounts
            WHERE user_id = ?
        `).get(req.user.userId);

        if (!account) {
            return res.status(404).json({
                ok: false,
                error: "ACCOUNT_NOT_FOUND"
            });
        }

        const movements = await db.prepare(`
            SELECT
                id,
                transaction_id,
                type,
                amount_cents,
                currency,
                direction,
                status,
                description,
                reference,
                created_at
            FROM ledger_entries
            WHERE account_id = ?
            ORDER BY created_at DESC, id DESC
        `).all(account.id);

        res.json({
            ok: true,
            movements: movements.map(item => ({
                id: item.id,
                transaction_id: item.transaction_id,
                type: item.type,
                amount: item.amount_cents / 100,
                currency: item.currency,
                direction: item.direction,
                status: item.status,
                description: item.description,
                reference: item.reference,
                created_at: item.created_at
            }))
        });

    } catch (error) {
        console.error("GET /finance/movements:", error);

        res.status(500).json({
            ok: false,
            error: "INTERNAL_ERROR"
        });
    }
});

// ============================================================
// GARANTÍA DE CRÉDITO
// ============================================================

router.post("/guarantee", authenticate, async (req, res) => {
    try {
        const { amount } = req.body || {};

        if (!amount || amount <= 0) {
            return res.status(400).json({ ok: false, error: "INVALID_AMOUNT" });
        }

        const account = await db.prepare(`SELECT id FROM accounts WHERE user_id = ?`).get(req.user.userId);
        if (!account) return res.status(404).json({ ok: false, error: "ACCOUNT_NOT_FOUND" });

        const result = await allocateGuarantee({
            userId: req.user.userId,
            accountId: account.id,
            amount: amount,
            currency: "USD"
        });

        res.status(201).json({
            ok: true,
            transaction: result
        });

    } catch (error) {
        console.error("POST /finance/guarantee:", error);
        res.status(500).json({ ok: false, error: error.message || "INTERNAL_ERROR" });
    }
});

// ============================================================
// PAGO DE CRÉDITO
// ============================================================

router.post("/pay-credit", authenticate, async (req, res) => {
    try {
        const { amount } = req.body || {};

        if (!amount || amount <= 0) {
            return res.status(400).json({ ok: false, error: "INVALID_AMOUNT" });
        }

        const account = await db.prepare(`SELECT id FROM accounts WHERE user_id = ?`).get(req.user.userId);
        if (!account) return res.status(404).json({ ok: false, error: "ACCOUNT_NOT_FOUND" });

        const result = await simulateCreditPayment({
            userId: req.user.userId,
            accountId: account.id,
            amount: amount,
            currency: "USD"
        });

        res.status(201).json({
            ok: true,
            transaction: result
        });

    } catch (error) {
        console.error("POST /finance/pay-credit:", error);
        res.status(500).json({ ok: false, error: error.message || "INTERNAL_ERROR" });
    }
});

// ============================================================
// TRANSFERENCIA INTERNA
// ============================================================

router.post("/transfer", authenticate, async (req, res) => {
    try {
        const {
            destination_account_number,
            amount,
            description
        } = req.body || {};

        if (!destination_account_number) {
            return res.status(400).json({
                ok: false,
                error: "DESTINATION_ACCOUNT_REQUIRED"
            });
        }

        const account = await db.prepare(`
            SELECT id
            FROM accounts
            WHERE user_id = ?
        `).get(req.user.userId);

        if (!account) {
            return res.status(404).json({
                ok: false,
                error: "ACCOUNT_NOT_FOUND"
            });
        }

        const result = await transferBetweenAccounts({
            userId: req.user.userId,
            sourceAccountId: account.id,
            destinationAccountNumber: String(destination_account_number).trim(),
            amount,
            currency: "USD",
            description: description || "Internal test transfer"
        });

        res.status(201).json({
            ok: true,
            environment: "TEST",
            transaction: result
        });

    } catch (error) {
        console.error("POST /finance/transfer:", error);

        const knownErrors = {
            INVALID_AMOUNT: 400,
            UNSUPPORTED_CURRENCY: 400,
            SOURCE_ACCOUNT_NOT_FOUND: 404,
            DESTINATION_ACCOUNT_NOT_FOUND: 404,
            SAME_ACCOUNT: 400,
            UNAUTHORIZED_SOURCE_ACCOUNT: 403,
            SOURCE_ACCOUNT_NOT_ACTIVE: 403,
            DESTINATION_ACCOUNT_NOT_ACTIVE: 403,
            INSUFFICIENT_FUNDS: 400
        };

        return res.status(knownErrors[error.message] || 500).json({
            ok: false,
            error: error.message || "INTERNAL_ERROR"
        });
    }
});

// ============================================================
// NOTIFICACIONES
// ============================================================

router.get("/notifications", authenticate, async (req, res) => {
    try {
        const notifications = await db.prepare(`
            SELECT
                id,
                type,
                title,
                message,
                read_at,
                created_at
            FROM notifications
            WHERE user_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT 100
        `).all(req.user.userId);

        res.json({
            ok: true,
            notifications
        });

    } catch (error) {
        console.error("GET /finance/notifications:", error);

        res.status(500).json({
            ok: false,
            error: "INTERNAL_ERROR"
        });
    }
});

router.post("/notifications/read", authenticate, async (req, res) => {
    try {
        await db.prepare(`
            UPDATE notifications
            SET read_at = CURRENT_TIMESTAMP
            WHERE user_id = ? AND read_at IS NULL
        `).run(req.user.userId);
        res.json({ ok: true });
    } catch (error) {
        console.error("POST /finance/notifications/read:", error);
        res.status(500).json({ ok: false, error: "INTERNAL_ERROR" });
    }
});

router.post("/notify-hold", authenticate, async (req, res) => {
    try {
        const { operationType, amount } = req.body || {};
        const parsedAmount = Number(amount);
        const amountStr = parsedAmount > 0 ? ` de $${parsedAmount.toFixed(2)} USD` : "";
        const opName = operationType || "transferencia/retiro";
        const msg = `Tu intento de ${opName}${amountStr} ha sido retenido por medidas de seguridad Anti-Lavado (AML). Por favor comunícate con tu asesor en VeraTransfers para autorizar el desbloqueo.`;

        await db.prepare(`
            INSERT INTO notifications (user_id, type, title, message)
            VALUES (?, 'warning', '⚠️ Operación Retenida', ?)
        `).run(req.user.userId, msg);

        res.json({ ok: true, message: "Notificación registrada" });
    } catch (error) {
        console.error("POST /finance/notify-hold:", error);
        res.status(500).json({ ok: false, error: "INTERNAL_ERROR" });
    }
});

// ============================================================
// ADMIN — ACREDITAR FONDOS DE PRUEBA
// ============================================================

router.post(
    "/admin/test-funds",
    authenticate,
    requireAdmin,
    async (req, res) => {

        try {
            const {
                account_id,
                amount,
                concept
            } = req.body || {};

            if (!account_id) {
                return res.status(400).json({
                    ok: false,
                    error: "ACCOUNT_REQUIRED"
                });
            }

            const result = await creditTestFunds({
                adminUserId: req.user.userId,
                accountId: Number(account_id),
                amount,
                currency: "USD",
                concept: concept || "Test Funds"
            });

            const account = await getAccount(result.accountId);

            res.status(201).json({
                ok: true,
                environment: "TEST",
                message: "Fondos de prueba acreditados correctamente",
                account: {
                    id: account.id,
                    account_number: account.account_number,
                    balance: account.balance_cents / 100,
                    available_balance: account.available_balance_cents / 100,
                    currency: account.currency
                },
                transaction: result
            });

        } catch (error) {
            console.error("POST /finance/admin/test-funds:", error);

            const knownErrors = {
                INVALID_AMOUNT: 400,
                UNSUPPORTED_CURRENCY: 400,
                ACCOUNT_NOT_FOUND: 404,
                ACCOUNT_NOT_ACTIVE: 403
            };

            return res.status(knownErrors[error.message] || 500).json({
                ok: false,
                error: error.message || "INTERNAL_ERROR"
            });
        }
    }
);

// ============================================================
// ADMIN — VER LEDGER DE UNA CUENTA
// ============================================================

router.get(
    "/admin/accounts/:accountId/movements",
    authenticate,
    requireAdmin,
    async (req, res) => {

        try {
            const account = await getAccount(Number(req.params.accountId));

            if (!account) {
                return res.status(404).json({
                    ok: false,
                    error: "ACCOUNT_NOT_FOUND"
                });
            }

            const movements = await db.prepare(`
                SELECT
                    id,
                    transaction_id,
                    type,
                    amount_cents,
                    currency,
                    direction,
                    status,
                    description,
                    reference,
                    created_at,
                    created_by
                FROM ledger_entries
                WHERE account_id = ?
                ORDER BY created_at DESC, id DESC
            `).all(account.id);

            res.json({
                ok: true,
                account: {
                    id: account.id,
                    account_number: account.account_number,
                    user_name: account.user_name,
                    user_email: account.user_email
                },
                movements: movements.map(item => ({
                    ...item,
                    amount: item.amount_cents / 100
                }))
            });

        } catch (error) {
            console.error("GET admin movements:", error);

            res.status(500).json({
                ok: false,
                error: "INTERNAL_ERROR"
            });
        }
    }
);

// =====================================================
// SIMULAR USO DE CRÉDITO (SANDBOX)
// =====================================================

router.post("/spend-credit", authenticate, async (req, res) => {
    try {
        const { amount } = req.body;
        
        if (!amount || amount <= 0) {
            return res.status(400).json({ ok: false, error: "Monto inválido" });
        }

        const userId = (req.user && (req.user.userId || req.user.id)) || (req.usuario && req.usuario.id);
        const account = await db.prepare("SELECT id FROM accounts WHERE user_id = ?").get(userId);
        
        if (!account) {
            return res.status(404).json({ ok: false, error: "Cuenta no encontrada" });
        }

        const result = await simulateCreditPurchase({
            userId: userId,
            accountId: account.id,
            amount: Number(amount)
        });

        res.json({
            ok: true,
            message: "Compra simulada correctamente",
            transaction: result
        });
    } catch (error) {
        console.error("Error en simulación de compra:", error);
        res.status(400).json({ ok: false, error: error.message });
    }
});

// =====================================================
// PAGO DE COMPRA DE VEHÍCULO (DESDE NOTIFICACIÓN EXISTENTE)
// =====================================================

router.get("/vehicle-payment/lookup/:accountNumber", authenticate, async (req, res) => {
    try {
        const account = await db.prepare(`
            SELECT id, account_number, balance_cents, available_balance_cents, status, alert_mode
            FROM accounts
            WHERE user_id = ?
        `).get(req.user.userId);

        if (!account) {
            return res.status(404).json({ ok: false, valid: false, reason: "Cuenta del cliente no encontrada." });
        }
        if (account.alert_mode !== "vehicle_loan") {
            return res.status(403).json({
                ok: false,
                valid: false,
                reason: "Tu cuenta no tiene habilitados fondos asignados para compra de vehículo."
            });
        }

        const rawNum = String(req.params.accountNumber || "").trim().replace(/\s+/g, "");
        if (!rawNum) {
            return res.status(400).json({ ok: false, valid: false, reason: "Debes ingresar el número de cuenta receptora." });
        }

        const resp = await fetch(
            `${DIRECTORY_API_URL}/api/demo-receiver/directory/lookup/${encodeURIComponent(rawNum)}`,
            { headers: { "X-Demo-Bridge-Key": DEMO_BRIDGE_SECRET } }
        );
        const data = await resp.json().catch(() => ({ ok: false, valid: false, reason: "Respuesta inválida del directorio receptor." }));

        await db.prepare(`
            INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
            VALUES (?, 'VEHICLE_PAYMENT_LOOKUP', 'account', ?, ?)
        `).run(
            req.user.userId,
            account.id,
            JSON.stringify({ query: rawNum, http_status: resp.status, valid: Boolean(data.valid) })
        );

        return res.status(resp.status).json({
            ...data,
            environment_notice: DEMO_ENV_NOTICE
        });
    } catch (error) {
        console.error("GET /finance/vehicle-payment/lookup:", error);
        return res.status(502).json({
            ok: false,
            valid: false,
            reason: `Servicio receptor COPART DEMO no disponible: ${error.message}`
        });
    }
});

router.post("/vehicle-payment/execute", authenticate, async (req, res) => {
    try {
        const userId = req.user.userId;
        const toAccountNumber = String(req.body.to_account_number || "").trim().replace(/\s+/g, "");
        const amountCents = Number(req.body.amount_cents);
        const concept = String(req.body.concept || "").trim();
        const idempotencyKey =
            String(req.body.idempotency_key || req.headers["idempotency-key"] || "").trim() ||
            `IDEM-VEH-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

        if (!toAccountNumber) {
            return res.status(400).json({ ok: false, reason: "Debes ingresar el número de cuenta receptora COPART." });
        }
        if (!Number.isInteger(amountCents) || amountCents <= 0) {
            return res.status(400).json({ ok: false, reason: "El importe debe ser mayor a $0.00 DEMO." });
        }

        const user = await db.prepare(`SELECT id, name, email FROM users WHERE id = ?`).get(userId);
        const account = await db.prepare(`
            SELECT id, account_number, balance_cents, available_balance_cents, currency, status, alert_mode
            FROM accounts
            WHERE user_id = ?
        `).get(userId);

        if (!user || !account) {
            return res.status(404).json({ ok: false, reason: "Cuenta de cliente no encontrada." });
        }
        if (account.status !== "active") {
            return res.status(403).json({ ok: false, reason: "La cuenta emisora no está activa." });
        }
        if (account.alert_mode !== "vehicle_loan") {
            return res.status(403).json({
                ok: false,
                reason: "Esta operación solo está disponible desde fondos asignados para Compra de Vehículo."
            });
        }

        // 1. Idempotencia: evitar doble débito y doble crédito
        const existing = await db.prepare(`
            SELECT * FROM vehicle_copart_payments WHERE idempotency_key = ? AND user_id = ?
        `).get(idempotencyKey, userId);

        if (existing) {
            const latestAcc = await db.prepare(`SELECT balance_cents, available_balance_cents FROM accounts WHERE id = ?`).get(account.id);
            return res.status(existing.status === "completed" ? 200 : 400).json({
                ok: existing.status === "completed",
                idempotent_replay: true,
                message: existing.status === "completed" ? "TRANSFERENCIA EXITOSA" : "OPERACIÓN RECHAZADA",
                status_label: existing.status === "completed" ? "COMPLETADA" : String(existing.status).toUpperCase(),
                payment: existing,
                new_balance_cents: latestAcc ? latestAcc.balance_cents : account.balance_cents,
                receiver_receipt_code: existing.receiver_receipt_code,
                reason: existing.error_reason || undefined,
                environment_notice: DEMO_ENV_NOTICE
            });
        }

        const authorizedCents = Math.min(Number(account.balance_cents || 0), Number(account.available_balance_cents || 0));
        if (amountCents > authorizedCents) {
            return res.status(400).json({
                ok: false,
                reason: `El importe excede el saldo autorizado para compra de vehículo ($${(authorizedCents / 100).toFixed(2)} DEMO).`,
                authorized_balance_cents: authorizedCents,
                environment_notice: DEMO_ENV_NOTICE
            });
        }

        const fromAccNumber = account.account_number || ("VT-" + String(account.id).padStart(6, "0"));
        const transferId = `TRF-VEH-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

        // 2. Fase 1: Débito atómico condicionado al saldo en accounts + registro pendiente
        const debitUpdate = await db.prepare(`
            UPDATE accounts
            SET balance_cents = balance_cents - ?,
                available_balance_cents = available_balance_cents - ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND balance_cents >= ? AND available_balance_cents >= ?
        `).run(amountCents, amountCents, account.id, amountCents, amountCents);

        if (!debitUpdate || debitUpdate.changes !== 1) {
            return res.status(400).json({
                ok: false,
                reason: "Saldo autorizado insuficiente al momento de procesar el débito.",
                environment_notice: DEMO_ENV_NOTICE
            });
        }

        await db.prepare(`
            INSERT INTO vehicle_copart_payments
            (transfer_id, idempotency_key, user_id, account_id, from_account_number, to_account_number, amount_cents, currency, concept, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        `).run(transferId, idempotencyKey, userId, account.id, fromAccNumber, toAccountNumber, amountCents, account.currency || "USD", concept);

        // 3. Fase 2: Solicitar abono autenticado al servidor receptor COPART DEMO y esperar confirmación efectiva
        try {
            const resp = await fetch(`${DIRECTORY_API_URL}/api/demo-receiver/receive`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Demo-Bridge-Key": DEMO_BRIDGE_SECRET
                },
                body: JSON.stringify({
                    transfer_id: transferId,
                    idempotency_key: idempotencyKey,
                    receiver_account_number: toAccountNumber,
                    sender_account_code: fromAccNumber,
                    sender_name: user.name,
                    amount_cents: amountCents,
                    currency: "DEMO-USD",
                    concept: concept || "Pago DEMO Compra de Vehículo"
                })
            });
            const recData = await resp.json().catch(() => ({ ok: false, reason: `HTTP ${resp.status}` }));

            if (!resp.ok || !recData.ok) {
                const rejectReason = recData.reason || `El servidor receptor rechazó el pago (HTTP ${resp.status}).`;
                await db.prepare(`
                    UPDATE accounts
                    SET balance_cents = balance_cents + ?,
                        available_balance_cents = available_balance_cents + ?,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `).run(amountCents, amountCents, account.id);

                await db.prepare(`
                    UPDATE vehicle_copart_payments
                    SET status = 'rejected', error_reason = ?
                    WHERE transfer_id = ?
                `).run(rejectReason, transferId);

                await db.prepare(`
                    INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                    VALUES (?, 'VEHICLE_PAYMENT_ROLLED_BACK', 'account', ?, ?)
                `).run(userId, account.id, JSON.stringify({ transfer_id: transferId, to_account_number: toAccountNumber, amount_cents: amountCents, reason: rejectReason }));

                const restoredAcc = await db.prepare(`SELECT balance_cents FROM accounts WHERE id = ?`).get(account.id);
                return res.status(resp.status >= 400 ? resp.status : 400).json({
                    ok: false,
                    rolled_back: true,
                    transfer_id: transferId,
                    reason: rejectReason,
                    new_balance_cents: restoredAcc ? restoredAcc.balance_cents : account.balance_cents,
                    environment_notice: DEMO_ENV_NOTICE
                });
            }

            // 4. Confirmación efectiva del receptor: consolidar comprobante, historial (ledger_entries + transactions) y auditoría
            // NOTA: NO se inserta ninguna notificación nueva en la tabla notifications para no duplicar ni crear una tercera notificación.
            const resolvedCode = recData.receiver_account_code || toAccountNumber;
            const resolvedNumber = recData.receiver_account_number || toAccountNumber;
            const resolvedHolder = recData.receiver_holder_name || "";
            const resolvedEntity = recData.receiver_entity_name || "COPART DEMO";
            const receiptCode = recData.receipt_code || "";

            await db.prepare(`
                UPDATE vehicle_copart_payments
                SET status = 'completed',
                    to_account_code = ?,
                    to_account_number = ?,
                    to_holder_name = ?,
                    to_entity_name = ?,
                    receiver_receipt_code = ?,
                    completed_at = CURRENT_TIMESTAMP
                WHERE transfer_id = ?
            `).run(resolvedCode, resolvedNumber, resolvedHolder, resolvedEntity, receiptCode, transferId);

            const descText = `Pago DEMO Compra de Vehículo a ${resolvedHolder} (${resolvedEntity} · Cuenta ${resolvedNumber}) · Comprobante ${receiptCode}${concept ? " · " + concept : ""}`;

            const txInsert = await db.prepare(`
                INSERT INTO transactions (from_account_id, to_account_id, amount_cents, currency, status, description)
                VALUES (?, NULL, ?, ?, 'completed', ?)
            `).run(account.id, amountCents, account.currency || "USD", descText);

            await db.prepare(`
                INSERT INTO ledger_entries
                (account_id, transaction_id, type, amount_cents, currency, direction, status, description, reference, created_by)
                VALUES (?, ?, 'vehicle_copart_payment', ?, ?, 'debit', 'completed', ?, ?, ?)
            `).run(account.id, txInsert.lastInsertRowid || null, amountCents, account.currency || "USD", descText, transferId, userId);

            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'VEHICLE_PAYMENT_COMPLETED', 'account', ?, ?)
            `).run(
                userId,
                account.id,
                JSON.stringify({
                    transfer_id: transferId,
                    receiver_receipt_code: receiptCode,
                    to_account_number: resolvedNumber,
                    to_holder_name: resolvedHolder,
                    to_entity_name: resolvedEntity,
                    amount_cents: amountCents,
                    receiver_balance_cents: recData.receiver_balance_cents
                })
            );

            const completedPayment = await db.prepare(`SELECT * FROM vehicle_copart_payments WHERE transfer_id = ?`).get(transferId);
            const updatedAcc = await db.prepare(`SELECT balance_cents, available_balance_cents FROM accounts WHERE id = ?`).get(account.id);

            return res.json({
                ok: true,
                idempotent_replay: false,
                message: "TRANSFERENCIA EXITOSA",
                status_label: "COMPLETADA",
                payment: completedPayment,
                new_balance_cents: updatedAcc ? updatedAcc.balance_cents : account.balance_cents - amountCents,
                receiver_balance_cents: recData.receiver_balance_cents,
                receiver_receipt_code: receiptCode,
                environment_notice: DEMO_ENV_NOTICE
            });
        } catch (netErr) {
            const reason = `Error de comunicación con el servidor receptor COPART DEMO (${netErr.message}). Débito revertido.`;
            await db.prepare(`
                UPDATE accounts
                SET balance_cents = balance_cents + ?,
                    available_balance_cents = available_balance_cents + ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(amountCents, amountCents, account.id);

            await db.prepare(`
                UPDATE vehicle_copart_payments
                SET status = 'rejected', error_reason = ?
                WHERE transfer_id = ?
            `).run(reason, transferId);

            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'VEHICLE_PAYMENT_NETWORK_ROLLBACK', 'account', ?, ?)
            `).run(userId, account.id, JSON.stringify({ transfer_id: transferId, error: netErr.message }));

            const restoredAcc = await db.prepare(`SELECT balance_cents FROM accounts WHERE id = ?`).get(account.id);
            return res.status(502).json({
                ok: false,
                rolled_back: true,
                transfer_id: transferId,
                reason,
                new_balance_cents: restoredAcc ? restoredAcc.balance_cents : account.balance_cents,
                environment_notice: DEMO_ENV_NOTICE
            });
        }
    } catch (error) {
        console.error("POST /finance/vehicle-payment/execute:", error);
        return res.status(500).json({ ok: false, reason: "Error interno procesando el pago vehicular DEMO." });
    }
});

router.get("/vehicle-payment/receipt/:transferId", authenticate, async (req, res) => {
    try {
        const transferId = String(req.params.transferId || "").trim();
        const payment = await db.prepare(`
            SELECT * FROM vehicle_copart_payments WHERE transfer_id = ? AND user_id = ?
        `).get(transferId, req.user.userId);

        if (!payment) {
            return res.status(404).json({ ok: false, reason: "Comprobante de pago vehicular DEMO no encontrado." });
        }

        return res.json({
            ok: true,
            environment_notice: DEMO_ENV_NOTICE,
            receipt: {
                ...payment,
                status_label: payment.status === "completed" ? "COMPLETADA" : String(payment.status).toUpperCase(),
                disclaimer: DEMO_ENV_NOTICE
            }
        });
    } catch (error) {
        console.error("GET /finance/vehicle-payment/receipt:", error);
        return res.status(500).json({ ok: false, reason: "Error cargando comprobante DEMO." });
    }
});

module.exports = router;
