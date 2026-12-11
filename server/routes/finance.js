const crypto = require("crypto");
const express = require("express");
const jwt = require("jsonwebtoken");

const INTERNAL_ENV_NOTICE = "OPERACIÓN INTERNA VERATRANSFERS — COMPRA DE VEHÍCULO (ENTORNO DE PRUEBAS) — No representa una transferencia bancaria externa ni dinero real";
const AUTHORIZED_VEHICLE_ACCOUNT_NUMBER = "900081873745357580";
const AUTHORIZED_VEHICLE_ENTITIES = new Set(["COPART"]);
const FORBIDDEN_RECIPIENT_REGEX = /(@|zelle|cashapp|venmo|paypal|western\s*union|remesa|personal|propia|tercero|amigo|familiar|banco\s*externo|bank\s*of\s*america|\bbofa\b|\bchase\b|wells\s*fargo|citibank|\bwire\b|\bach\b|routing|swift|iban|clabe|\+\d{1,3}[\s-]?\(?\d{3}\)?)/i;
const VALID_VEHICLE_CONCEPT_REGEX = /(veh[ií]culo|compra|lote|subasta|unidad|auto|carro|camioneta|copart|vehicular)/i;

function containsForbiddenPattern(text) {
    return FORBIDDEN_RECIPIENT_REGEX.test(String(text || "").trim());
}

function isValidVehicleConcept(concept) {
    const clean = String(concept || "").trim();
    if (clean.length < 5) return false;
    if (containsForbiddenPattern(clean)) return false;
    return VALID_VEHICLE_CONCEPT_REGEX.test(clean);
}

function isAuthorizedVehicleReceivingAccount(acc) {
    if (!acc) return false;
    const accountNumber = String(acc.account_number || "").trim();
    const entity = String(acc.entity_name || "").trim().toUpperCase();
    const purpose = String(acc.purpose || "").trim().toLowerCase();
    const currency = String(acc.currency || "").trim().toUpperCase();
    return (
        accountNumber === AUTHORIZED_VEHICLE_ACCOUNT_NUMBER &&
        acc.status === "active" &&
        (acc.scope || "internal") === "internal" &&
        Number(acc.is_institutional || 0) === 1 &&
        currency === "USD" &&
        purpose === "vehicle_purchase" &&
        AUTHORIZED_VEHICLE_ENTITIES.has(entity)
    );
}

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
// TRANSFERENCIA INTERNA (BLOQUEADA — EXCLUSIVO COMPRA DE VEHÍCULOS)
// ============================================================

router.post("/transfer", authenticate, async (req, res) => {
    try {
        await db.prepare(`
            INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
            VALUES (?, 'BLOCKED_ALTERNATIVE_TRANSFER_ROUTE', 'user', ?, ?)
        `).run(
            req.user.userId,
            req.user.userId,
            JSON.stringify({
                destination: String((req.body || {}).destination_account_number || "").slice(0, 64),
                reason: "Ruta general bloqueada: solo se permiten pagos de compra de vehículos a COPART"
            })
        );
    } catch (_) {}

    return res.status(403).json({
        ok: false,
        error: "TRANSFER_ROUTE_RESTRICTED",
        reason: "Operación bloqueada: no se permiten transferencias a cuentas personales, terceros, Zelle ni bancos externos. Únicamente se admiten pagos relacionados con compra de vehículos hacia la cuenta institucional autorizada de COPART."
    });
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
// ADMINISTRACIÓN EXCLUSIVA — CUENTAS RECEPTORAS PROPIAS
// =====================================================

function normalizeReceivingAccount(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        account_code: row.account_code,
        account_number: row.account_number,
        holder_name: row.holder_name,
        entity_name: row.entity_name,
        account_type: row.account_type,
        purpose: row.purpose || "vehicle_purchase",
        scope: row.scope || "internal",
        currency: row.currency || "USD",
        balance_cents: Number(row.balance_cents || 0),
        max_tx_cents: Number(row.max_tx_cents || 5000000),
        daily_limit_cents: Number(row.daily_limit_cents || 10000000),
        status: row.status || "active",
        is_institutional: Number(row.is_institutional || 0),
        operations_count: row.operations_count !== undefined ? Number(row.operations_count) : undefined,
        created_at: row.created_at instanceof Date ? row.created_at.toISOString().replace("T", " ").slice(0, 19) : String(row.created_at || ""),
        updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString().replace("T", " ").slice(0, 19) : String(row.updated_at || "")
    };
}

async function generateUniqueReceivingNumber() {
    for (let attempt = 0; attempt < 25; attempt++) {
        let digits = "9000";
        for (let i = 0; i < 14; i++) {
            digits += String(crypto.randomInt(0, 10));
        }
        const exists = await db.prepare(`SELECT id FROM receiving_accounts WHERE account_number = ?`).get(digits);
        if (!exists) return digits;
    }
    throw new Error("No se pudo generar un número de cuenta receptora único.");
}

router.get("/admin/receiving-accounts", authenticate, requireAdmin, async (req, res) => {
    try {
        const rows = await db.prepare(`
            SELECT ra.*,
                   (SELECT COUNT(*) FROM vehicle_copart_payments vp WHERE vp.to_account_number = ra.account_number AND vp.status = 'completed') AS operations_count
            FROM receiving_accounts ra
            ORDER BY ra.is_institutional DESC, ra.id DESC
        `).all();

        return res.json({
            ok: true,
            environment_notice: INTERNAL_ENV_NOTICE,
            accounts: rows.map(normalizeReceivingAccount)
        });
    } catch (error) {
        console.error("GET /finance/admin/receiving-accounts:", error);
        return res.status(500).json({ ok: false, reason: "Error consultando cuentas receptoras." });
    }
});

router.post("/admin/receiving-accounts", authenticate, requireAdmin, async (req, res) => {
    try {
        const body = req.body || {};
        const holderName = String(body.holder_name || "").trim();
        const entityName = String(body.entity_name || "").trim();
        const accountType = String(body.account_type || "Cuenta interna de recepción").trim();
        const scope = String(body.scope || "internal").trim().toLowerCase();
        const purpose = String(body.purpose || "vehicle_purchase").trim().toLowerCase();
        const currency = String(body.currency || "USD").trim().toUpperCase();
        const status = body.status === "inactive" ? "inactive" : "active";
        const maxTxCents = Number.isFinite(Number(body.max_tx_usd)) && Number(body.max_tx_usd) > 0
            ? Math.round(Number(body.max_tx_usd) * 100)
            : 5000000;
        const dailyLimitCents = Number.isFinite(Number(body.daily_limit_usd)) && Number(body.daily_limit_usd) > 0
            ? Math.round(Number(body.daily_limit_usd) * 100)
            : Math.max(10000000, maxTxCents);

        if (!holderName) {
            return res.status(400).json({ ok: false, reason: "El nombre del titular institucional es obligatorio." });
        }
        if (!entityName) {
            return res.status(400).json({ ok: false, reason: "La entidad institucional es obligatoria." });
        }
        if (scope !== "internal") {
            return res.status(400).json({ ok: false, reason: "No se permiten cuentas externas o bancarias ajenas al proceso de compra de vehículos." });
        }
        if (purpose !== "vehicle_purchase") {
            return res.status(400).json({ ok: false, reason: "Este módulo solo admite cuentas receptoras institucionales para compra de vehículos." });
        }
        if (!AUTHORIZED_VEHICLE_ENTITIES.has(entityName.toUpperCase())) {
            return res.status(400).json({ ok: false, reason: "Entidad no autorizada: únicamente se permiten cuentas institucionales autorizadas para compra de vehículos (COPART)." });
        }
        if (containsForbiddenPattern(holderName) || containsForbiddenPattern(entityName) || containsForbiddenPattern(accountType)) {
            return res.status(400).json({ ok: false, reason: "No se permiten destinatarios de uso personal, terceros, Zelle ni bancos externos." });
        }

        const existingSingle = await db.prepare(`SELECT id, account_number FROM receiving_accounts WHERE account_number = ?`).get(AUTHORIZED_VEHICLE_ACCOUNT_NUMBER);
        if (existingSingle) {
            return res.status(409).json({
                ok: false,
                reason: "Este módulo mantiene una única cuenta receptora institucional autorizada. No se permiten cuentas adicionales."
            });
        }

        const accountNumber = await generateUniqueReceivingNumber();
        const accountCode = `VT-REC-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

        const ins = await db.prepare(`
            INSERT INTO receiving_accounts
            (account_code, account_number, holder_name, entity_name, account_type, purpose, scope, currency, balance_cents, max_tx_cents, daily_limit_cents, status, is_institutional, created_by)
            VALUES (?, ?, ?, ?, ?, 'vehicle_purchase', 'internal', ?, 0, ?, ?, ?, 1, ?)
        `).run(accountCode, accountNumber, holderName, entityName.toUpperCase(), accountType, currency, maxTxCents, dailyLimitCents, status, req.user.userId);

        await db.prepare(`
            INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
            VALUES (?, 'ADMIN_RECEIVING_ACCOUNT_CREATED', 'receiving_account', ?, ?)
        `).run(
            req.user.userId,
            ins.lastInsertRowid || null,
            JSON.stringify({ account_code: accountCode, account_number: accountNumber, holder_name: holderName, entity_name: entityName, scope, status })
        );

        const created = await db.prepare(`SELECT * FROM receiving_accounts WHERE account_number = ?`).get(accountNumber);
        return res.status(201).json({
            ok: true,
            environment_notice: INTERNAL_ENV_NOTICE,
            account: normalizeReceivingAccount(created)
        });
    } catch (error) {
        console.error("POST /finance/admin/receiving-accounts:", error);
        return res.status(500).json({ ok: false, reason: "Error creando la cuenta receptora." });
    }
});

router.patch("/admin/receiving-accounts/:accountNumber/status", authenticate, requireAdmin, async (req, res) => {
    try {
        const cleanNum = String(req.params.accountNumber || "").trim().replace(/\s+/g, "");
        const nextStatus = String((req.body || {}).status || "").trim().toLowerCase();
        if (!["active", "inactive"].includes(nextStatus)) {
            return res.status(400).json({ ok: false, reason: "Estado inválido. Usa active o inactive." });
        }

        const acc = await db.prepare(`
            SELECT * FROM receiving_accounts WHERE account_number = ? OR account_code = ?
        `).get(cleanNum, cleanNum);

        if (!acc) {
            return res.status(404).json({ ok: false, reason: "NO SE ENCONTRÓ LA CUENTA DESTINATARIA." });
        }

        await db.prepare(`
            UPDATE receiving_accounts SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
        `).run(nextStatus, acc.id);

        await db.prepare(`
            INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
            VALUES (?, 'ADMIN_RECEIVING_ACCOUNT_STATUS_CHANGED', 'receiving_account', ?, ?)
        `).run(
            req.user.userId,
            acc.id,
            JSON.stringify({ account_number: acc.account_number, previous_status: acc.status, new_status: nextStatus })
        );

        const updated = await db.prepare(`SELECT * FROM receiving_accounts WHERE id = ?`).get(acc.id);
        return res.json({
            ok: true,
            account: normalizeReceivingAccount(updated)
        });
    } catch (error) {
        console.error("PATCH /finance/admin/receiving-accounts/status:", error);
        return res.status(500).json({ ok: false, reason: "Error actualizando el estado de la cuenta receptora." });
    }
});

router.get("/admin/receiving-accounts/:accountNumber/movements", authenticate, requireAdmin, async (req, res) => {
    try {
        const cleanNum = String(req.params.accountNumber || "").trim().replace(/\s+/g, "");
        const acc = await db.prepare(`
            SELECT * FROM receiving_accounts WHERE account_number = ? OR account_code = ?
        `).get(cleanNum, cleanNum);

        if (!acc) {
            return res.status(404).json({ ok: false, reason: "NO SE ENCONTRÓ LA CUENTA DESTINATARIA." });
        }

        const operations = await db.prepare(`
            SELECT vp.*, u.name AS sender_name, u.email AS sender_email
            FROM vehicle_copart_payments vp
            LEFT JOIN users u ON u.id = vp.user_id
            WHERE vp.to_account_number = ? OR vp.to_account_code = ?
            ORDER BY vp.id DESC
            LIMIT 100
        `).all(acc.account_number, acc.account_code);

        return res.json({
            ok: true,
            environment_notice: INTERNAL_ENV_NOTICE,
            account: normalizeReceivingAccount(acc),
            operations: operations.map(op => ({
                ...op,
                id: Number(op.id),
                amount_cents: Number(op.amount_cents || 0),
                created_at: op.created_at instanceof Date ? op.created_at.toISOString().replace("T", " ").slice(0, 19) : String(op.created_at || ""),
                completed_at: op.completed_at instanceof Date ? op.completed_at.toISOString().replace("T", " ").slice(0, 19) : String(op.completed_at || "")
            }))
        });
    } catch (error) {
        console.error("GET /finance/admin/receiving-accounts/movements:", error);
        return res.status(500).json({ ok: false, reason: "Error consultando movimientos de la cuenta receptora." });
    }
});

// =====================================================
// VALIDACIÓN Y EJECUCIÓN AUTÓNOMA EN VERATRANSFERS
// (SIN DEPENDENCIA OPERATIVA DE COPART)
// =====================================================

async function handleAutonomousRecipientLookup(req, res, requireVehicleLoan) {
    try {
        const account = await db.prepare(`
            SELECT id, account_number, balance_cents, available_balance_cents, status, alert_mode
            FROM accounts
            WHERE user_id = ?
        `).get(req.user.userId);

        if (!account) {
            return res.status(404).json({ ok: false, valid: false, reason: "Cuenta del cliente no encontrada." });
        }
        if (requireVehicleLoan && account.alert_mode !== "vehicle_loan") {
            return res.status(403).json({
                ok: false,
                valid: false,
                reason: "Tu cuenta no tiene habilitados fondos asignados para compra de vehículo."
            });
        }

        const rawNum = String(req.params.accountNumber || "").trim();
        if (!rawNum) {
            return res.status(400).json({ ok: false, valid: false, reason: "Debes ingresar manualmente el número de cuenta receptora autorizada." });
        }

        // Bloqueo estricto en backend: cuentas personales, propias, terceros, Zelle, correos, teléfonos o bancos externos
        const ownAccNum = String(account.account_number || "").trim();
        if (
            containsForbiddenPattern(rawNum) ||
            (ownAccNum && rawNum.toUpperCase() === ownAccNum.toUpperCase()) ||
            /^VT-/i.test(rawNum)
        ) {
            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'UNAUTHORIZED_RECIPIENT_BLOCKED', 'account', ?, ?)
            `).run(req.user.userId, account.id, JSON.stringify({ query: rawNum, reason: "personal_zelle_or_external_pattern" }));

            return res.status(403).json({
                ok: false,
                found: false,
                valid: false,
                reason: "Destinatario no permitido: no se admiten cuentas propias, personales, terceros, Zelle, correos, teléfonos ni bancos externos. Solo se autoriza la cuenta receptora institucional COPART para compra de vehículos.",
                environment_notice: INTERNAL_ENV_NOTICE
            });
        }

        if (rawNum !== AUTHORIZED_VEHICLE_ACCOUNT_NUMBER) {
            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'UNAUTHORIZED_RECIPIENT_BLOCKED', 'account', ?, ?)
            `).run(req.user.userId, account.id, JSON.stringify({ query: rawNum, reason: "not_authorized_account_number" }));

            return res.status(403).json({
                ok: false,
                found: false,
                valid: false,
                reason: "Cuenta receptora no autorizada: el número ingresado no coincide con la única cuenta institucional autorizada de COPART para compra de vehículos.",
                environment_notice: INTERNAL_ENV_NOTICE
            });
        }

        // Consulta 100% autónoma a la base de datos propia de VeraTransfers (coincidencia exacta por número de cuenta)
        const rec = await db.prepare(`
            SELECT * FROM receiving_accounts WHERE account_number = ?
        `).get(rawNum);

        if (!rec) {
            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'RECIPIENT_LOOKUP_NOT_FOUND', 'account', ?, ?)
            `).run(req.user.userId, account.id, JSON.stringify({ query: rawNum }));

            return res.status(404).json({
                ok: false,
                found: false,
                valid: false,
                reason: "NO SE ENCONTRÓ LA CUENTA DESTINATARIA. Únicamente se admite la cuenta institucional autorizada de COPART para compra de vehículos.",
                environment_notice: INTERNAL_ENV_NOTICE
            });
        }

        const normalized = normalizeReceivingAccount(rec);
        if (normalized.status !== "active") {
            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'RECIPIENT_LOOKUP_INACTIVE', 'account', ?, ?)
            `).run(req.user.userId, account.id, JSON.stringify({ query: rawNum, status: normalized.status }));

            return res.status(409).json({
                ok: false,
                found: true,
                valid: false,
                reason: "LA CUENTA DESTINATARIA NO ESTÁ DISPONIBLE.",
                environment_notice: INTERNAL_ENV_NOTICE
            });
        }

        if (!isAuthorizedVehicleReceivingAccount(normalized)) {
            await db.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'UNAUTHORIZED_RECIPIENT_BLOCKED', 'account', ?, ?)
            `).run(req.user.userId, account.id, JSON.stringify({ query: rawNum, entity: normalized.entity_name, purpose: normalized.purpose }));

            return res.status(403).json({
                ok: false,
                found: true,
                valid: false,
                reason: "Cuenta destinataria no autorizada: únicamente se admiten cuentas institucionales autorizadas para compra de vehículos (COPART).",
                environment_notice: INTERNAL_ENV_NOTICE
            });
        }

        await db.prepare(`
            INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
            VALUES (?, 'RECIPIENT_LOOKUP_VERIFIED', 'account', ?, ?)
        `).run(req.user.userId, account.id, JSON.stringify({ account_number: normalized.account_number, entity_name: normalized.entity_name, purpose: normalized.purpose }));

        return res.status(200).json({
            ok: true,
            found: true,
            valid: true,
            environment_notice: INTERNAL_ENV_NOTICE,
            account: {
                id: normalized.id,
                account_code: normalized.account_code,
                account_number: normalized.account_number,
                holder_name: normalized.holder_name,
                entity_name: normalized.entity_name,
                account_type: normalized.account_type,
                purpose: normalized.purpose,
                scope: normalized.scope,
                currency: normalized.currency,
                status: normalized.status,
                max_tx_cents: normalized.max_tx_cents,
                daily_limit_cents: normalized.daily_limit_cents,
                created_at: normalized.created_at
            }
        });
    } catch (error) {
        console.error("GET recipient lookup error:", error);
        return res.status(500).json({ ok: false, valid: false, reason: "Error interno consultando la cuenta destinataria." });
    }
}

router.get("/vehicle-payment/lookup/:accountNumber", authenticate, (req, res) =>
    handleAutonomousRecipientLookup(req, res, true)
);
router.get("/recipients/lookup/:accountNumber", authenticate, (req, res) =>
    handleAutonomousRecipientLookup(req, res, false)
);

router.post("/vehicle-payment/execute", authenticate, async (req, res) => {
    try {
        const userId = req.user.userId;
        const toAccountNumber = String(req.body.to_account_number || "").trim();
        const amountCents = Number(req.body.amount_cents);
        const vehicleReference = String(req.body.vehicle_reference || "").trim();
        const concept = String(req.body.concept || "").trim();
        const idempotencyKey =
            String(req.body.idempotency_key || req.headers["idempotency-key"] || "").trim() ||
            `IDEM-VEH-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

        if (!toAccountNumber) {
            return res.status(400).json({ ok: false, reason: "Debes ingresar manualmente el número de cuenta receptora autorizada (COPART)." });
        }
        if (containsForbiddenPattern(toAccountNumber) || /^VT-/i.test(toAccountNumber)) {
            return res.status(403).json({
                ok: false,
                reason: "Operación rechazada: no se permiten pagos hacia cuentas personales, terceros, Zelle, correos, teléfonos ni bancos externos. Únicamente se admite la cuenta institucional COPART para compra de vehículos."
            });
        }
        if (toAccountNumber !== AUTHORIZED_VEHICLE_ACCOUNT_NUMBER) {
            return res.status(403).json({
                ok: false,
                reason: "Cuenta receptora no autorizada: únicamente se admite la única cuenta institucional autorizada de COPART para compra de vehículos."
            });
        }
        if (!Number.isInteger(amountCents) || amountCents <= 0) {
            return res.status(400).json({ ok: false, reason: "El importe debe ser mayor a $0.00 USD." });
        }
        if (!vehicleReference || vehicleReference.length < 3 || containsForbiddenPattern(vehicleReference)) {
            return res.status(400).json({
                ok: false,
                reason: "Referencia obligatoria: debes indicar el número de lote, vehículo u operación asociada a la compra del vehículo."
            });
        }
        if (!isValidVehicleConcept(concept)) {
            return res.status(400).json({
                ok: false,
                reason: "Concepto obligatorio: la operación debe corresponder expresamente a un pago relacionado con compra de vehículo (no se permiten conceptos personales, Zelle ni remesas)."
            });
        }

        const runAtomic = db.transaction(async (tx) => {
            const user = await tx.prepare(`SELECT id, name, email FROM users WHERE id = ?`).get(userId);
            const account = await tx.prepare(`
                SELECT id, account_number, balance_cents, available_balance_cents, currency, status, alert_mode
                FROM accounts
                WHERE user_id = ?
            `).get(userId);

            if (!user || !account) {
                return { httpStatus: 404, body: { ok: false, reason: "Cuenta de cliente no encontrada." } };
            }
            if (account.status !== "active") {
                return { httpStatus: 403, body: { ok: false, reason: "La cuenta emisora no está activa." } };
            }
            if (account.alert_mode !== "vehicle_loan") {
                return {
                    httpStatus: 403,
                    body: { ok: false, reason: "Esta operación solo está disponible desde fondos asignados para Compra de Vehículo." }
                };
            }

            // 1. Idempotencia estricta dentro de la transacción
            const existing = await tx.prepare(`
                SELECT * FROM vehicle_copart_payments WHERE idempotency_key = ? AND user_id = ?
            `).get(idempotencyKey, userId);

            if (existing) {
                return {
                    httpStatus: existing.status === "completed" ? 200 : 400,
                    body: {
                        ok: existing.status === "completed",
                        idempotent_replay: true,
                        settlement_type: existing.settlement_type || "internal_completed",
                        message: existing.status === "completed" ? "OPERACIÓN INTERNA COMPLETADA" : "OPERACIÓN RECHAZADA",
                        status_label: existing.status === "completed" ? "OPERACIÓN INTERNA COMPLETADA" : String(existing.status).toUpperCase(),
                        payment: existing,
                        new_balance_cents: Number(account.balance_cents || 0),
                        receiver_receipt_code: existing.receiver_receipt_code,
                        reason: existing.error_reason || undefined,
                        environment_notice: INTERNAL_ENV_NOTICE
                    }
                };
            }

            // 2. Validar cuenta receptora en la base de datos propia de VeraTransfers (coincidencia exacta)
            const recRow = await tx.prepare(`
                SELECT * FROM receiving_accounts WHERE account_number = ?
            `).get(toAccountNumber);

            if (!recRow) {
                return {
                    httpStatus: 404,
                    body: { ok: false, reason: "NO SE ENCONTRÓ LA CUENTA DESTINATARIA.", environment_notice: INTERNAL_ENV_NOTICE }
                };
            }
            const rec = normalizeReceivingAccount(recRow);
            if (rec.status !== "active") {
                return {
                    httpStatus: 409,
                    body: { ok: false, reason: "LA CUENTA DESTINATARIA NO ESTÁ DISPONIBLE.", environment_notice: INTERNAL_ENV_NOTICE }
                };
            }

            // 3. Verificar autorización exclusiva para compra de vehículos (COPART institucional interna)
            if (account.account_number && toAccountNumber.toUpperCase() === String(account.account_number).toUpperCase()) {
                return {
                    httpStatus: 403,
                    body: {
                        ok: false,
                        reason: "Operación rechazada: no puedes transferir hacia tu propia cuenta.",
                        environment_notice: INTERNAL_ENV_NOTICE
                    }
                };
            }
            if (rec.scope === "external" || !isAuthorizedVehicleReceivingAccount(rec)) {
                await tx.prepare(`
                    INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                    VALUES (?, 'UNAUTHORIZED_RECIPIENT_BLOCKED', 'account', ?, ?)
                `).run(userId, account.id, JSON.stringify({ to_account_number: rec.account_number, entity: rec.entity_name, purpose: rec.purpose, scope: rec.scope }));

                return {
                    httpStatus: 403,
                    body: {
                        ok: false,
                        settlement_type: "unauthorized_recipient",
                        reason: "Cuenta destinataria no autorizada: únicamente se permiten pagos internos relacionados con compra de vehículos hacia la cuenta institucional COPART.",
                        environment_notice: INTERNAL_ENV_NOTICE
                    }
                };
            }

            // 4. Validar saldo disponible y límites (por transacción y diario)
            const authorizedCents = Math.min(Number(account.balance_cents || 0), Number(account.available_balance_cents || 0));
            if (amountCents > authorizedCents) {
                return {
                    httpStatus: 400,
                    body: {
                        ok: false,
                        reason: `El importe excede tu saldo autorizado ($${(authorizedCents / 100).toFixed(2)} USD).`,
                        authorized_balance_cents: authorizedCents,
                        environment_notice: INTERNAL_ENV_NOTICE
                    }
                };
            }
            if (rec.max_tx_cents > 0 && amountCents > rec.max_tx_cents) {
                return {
                    httpStatus: 400,
                    body: {
                        ok: false,
                        reason: `El importe excede el límite por operación de la cuenta receptora ($${(rec.max_tx_cents / 100).toFixed(2)} USD).`,
                        environment_notice: INTERNAL_ENV_NOTICE
                    }
                };
            }
            const dailySumRow = await tx.prepare(`
                SELECT COALESCE(SUM(amount_cents), 0) AS total
                FROM vehicle_copart_payments
                WHERE user_id = ? AND status = 'completed' AND DATE(created_at) = CURRENT_DATE
            `).get(userId);
            const todaySpentCents = Number(dailySumRow?.total || 0);
            if (rec.daily_limit_cents > 0 && todaySpentCents + amountCents > rec.daily_limit_cents) {
                return {
                    httpStatus: 400,
                    body: {
                        ok: false,
                        reason: `Esta operación excede el límite diario permitido ($${(rec.daily_limit_cents / 100).toFixed(2)} USD).`,
                        environment_notice: INTERNAL_ENV_NOTICE
                    }
                };
            }

            // 5. Débito y crédito atómicos dentro de la base de datos de VeraTransfers
            const debitUpdate = await tx.prepare(`
                UPDATE accounts
                SET balance_cents = balance_cents - ?,
                    available_balance_cents = available_balance_cents - ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND balance_cents >= ? AND available_balance_cents >= ?
            `).run(amountCents, amountCents, account.id, amountCents, amountCents);

            if (!debitUpdate || debitUpdate.changes !== 1) {
                return {
                    httpStatus: 400,
                    body: { ok: false, reason: "Saldo disponible insuficiente al procesar el débito.", environment_notice: INTERNAL_ENV_NOTICE }
                };
            }

            await tx.prepare(`
                UPDATE receiving_accounts
                SET balance_cents = balance_cents + ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(amountCents, rec.id);

            const fromAccNumber = account.account_number || ("VT-" + String(account.id).padStart(6, "0"));
            const transferId = `TRF-VEH-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
            const receiptCode = `VTR-INT-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
            const descText = `Pago compra de vehículo (${vehicleReference}) a ${rec.holder_name} (${rec.entity_name} · Cuenta ${rec.account_number}) · Comprobante ${receiptCode} · ${concept}`;

            const txInsert = await tx.prepare(`
                INSERT INTO transactions (from_account_id, to_account_id, amount_cents, currency, status, description)
                VALUES (?, NULL, ?, ?, 'completed', ?)
            `).run(account.id, amountCents, account.currency || "USD", descText);

            await tx.prepare(`
                INSERT INTO ledger_entries
                (account_id, transaction_id, type, amount_cents, currency, direction, status, description, reference, created_by)
                VALUES (?, ?, 'vehicle_copart_payment', ?, ?, 'debit', 'completed', ?, ?, ?)
            `).run(account.id, txInsert.lastInsertRowid || null, amountCents, account.currency || "USD", descText, transferId, userId);

            await tx.prepare(`
                INSERT INTO vehicle_copart_payments
                (transfer_id, idempotency_key, user_id, account_id, from_account_number, to_account_number, to_account_code, to_holder_name, to_entity_name, amount_cents, currency, concept, vehicle_reference, status, receiver_receipt_code, settlement_type, receiving_account_id, completed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, 'internal_completed', ?, CURRENT_TIMESTAMP)
            `).run(
                transferId,
                idempotencyKey,
                userId,
                account.id,
                fromAccNumber,
                rec.account_number,
                rec.account_code,
                rec.holder_name,
                rec.entity_name,
                amountCents,
                account.currency || "USD",
                concept,
                vehicleReference,
                receiptCode,
                rec.id
            );

            await tx.prepare(`
                INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
                VALUES (?, 'INTERNAL_VEHICLE_PAYMENT_COMPLETED', 'account', ?, ?)
            `).run(
                userId,
                account.id,
                JSON.stringify({
                    transfer_id: transferId,
                    receipt_code: receiptCode,
                    settlement_type: "internal_completed",
                    to_account_number: rec.account_number,
                    to_holder_name: rec.holder_name,
                    to_entity_name: rec.entity_name,
                    amount_cents: amountCents
                })
            );

            const completedPayment = await tx.prepare(`SELECT * FROM vehicle_copart_payments WHERE transfer_id = ?`).get(transferId);
            const updatedAcc = await tx.prepare(`SELECT balance_cents FROM accounts WHERE id = ?`).get(account.id);
            const updatedRec = await tx.prepare(`SELECT balance_cents FROM receiving_accounts WHERE id = ?`).get(rec.id);

            return {
                httpStatus: 200,
                body: {
                    ok: true,
                    idempotent_replay: false,
                    settlement_type: "internal_completed",
                    message: "OPERACIÓN INTERNA COMPLETADA",
                    status_label: "OPERACIÓN INTERNA COMPLETADA",
                    payment: completedPayment,
                    new_balance_cents: Number(updatedAcc?.balance_cents || 0),
                    receiver_balance_cents: Number(updatedRec?.balance_cents || 0),
                    receiver_receipt_code: receiptCode,
                    environment_notice: INTERNAL_ENV_NOTICE
                }
            };
        });

        const result = await runAtomic();
        return res.status(result.httpStatus).json(result.body);
    } catch (error) {
        console.error("POST /finance/vehicle-payment/execute:", error);
        return res.status(500).json({ ok: false, reason: "Error interno procesando la transferencia." });
    }
});

router.get("/vehicle-payment/receipt/:transferId", authenticate, async (req, res) => {
    try {
        const transferId = String(req.params.transferId || "").trim();
        const payment = await db.prepare(`
            SELECT * FROM vehicle_copart_payments WHERE transfer_id = ? AND user_id = ?
        `).get(transferId, req.user.userId);

        if (!payment) {
            return res.status(404).json({ ok: false, reason: "Comprobante no encontrado." });
        }

        const isInternal = (payment.settlement_type || "internal_completed") === "internal_completed";
        return res.json({
            ok: true,
            environment_notice: INTERNAL_ENV_NOTICE,
            receipt: {
                ...payment,
                settlement_type: payment.settlement_type || "internal_completed",
                status_label: payment.status === "completed"
                    ? (isInternal ? "OPERACIÓN INTERNA COMPLETADA" : "PAGO EXTERNO NO CONFIRMADO")
                    : String(payment.status).toUpperCase(),
                disclaimer: INTERNAL_ENV_NOTICE
            }
        });
    } catch (error) {
        console.error("GET /finance/vehicle-payment/receipt:", error);
        return res.status(500).json({ ok: false, reason: "Error cargando comprobante." });
    }
});

module.exports = router;
