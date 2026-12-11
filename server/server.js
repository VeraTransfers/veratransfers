const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const express = require('express');
const cors = require("cors");
const db = require("./database");
const financeRoutes = require('./routes/finance');

const usersRouter = require("./routes/users");
const authRouter = require("./routes/auth");
const accountRouter = require("./routes/account");
const adminRouter = require("./routes/admin");
const cardRouter = require("./routes/card");
const loansRouter = require("./routes/loans");
const supportRouter = require("./routes/support");
const demoSandboxRouter = (!process.env.VERCEL && process.env.USE_SQLITE === "true")
    ? require("./routes/demo_sandbox")
    : null;

const app = express();

const PORT = process.env.PORT || 3000;

/* =========================================
MIDDLEWARE & CORS RESTRINGIDO
========================================= */

const DEFAULT_ALLOWED_ORIGINS = [
    "https://veratransfers.vercel.app",
    "https://copart-eight.vercel.app",
    "https://copart-batalla-de-hinchadas.vercel.app",
    "http://127.0.0.1:3000",
    "http://localhost:3000",
    "http://127.0.0.1:4100",
    "http://localhost:5173",
    "http://127.0.0.1:5173"
];
const EXTRA_ORIGINS = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
const ALLOWED_ORIGIN_SET = new Set([...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ORIGINS]);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (
            ALLOWED_ORIGIN_SET.has(origin) ||
            /^https:\/\/veratransfers[a-z0-9-]*\.vercel\.app$/i.test(origin) ||
            /^https:\/\/copart-[a-z0-9-]+-batalla-de-hinchadas\.vercel\.app$/i.test(origin)
        ) {
            return callback(null, true);
        }
        return callback(new Error("Origen no autorizado por CORS"));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"]
}));
app.use(express.json({ limit: '10mb' }));

/* =========================================
SERVIR FRONTEND
========================================= */

app.use(
express.static(
path.join(__dirname, "..")
)
);

/* =========================================
ESTADO DEL SISTEMA
========================================= */

app.use('/api/finance', financeRoutes);
if (demoSandboxRouter) {
    app.use('/api/demo', demoSandboxRouter);
}

app.get("/api/status", (req, res) => {

res.json({
    ok: true,
    application: "VeraTransfers",
    environment: process.env.VERCEL ? "production" : "development",
    database: db.isSQLite ? "sqlite" : "postgres",
    currency: "USD",
    message: "Backend funcionando correctamente"
});

});

/* =========================================
USUARIOS
========================================= */

app.use(
"/api/users",
usersRouter
);

app.use(
"/api/loans",
loansRouter
);

/* =========================================
AUTENTICACIÃ“N
========================================= */

app.use(
"/api/auth",
authRouter
);

/* =========================================
CUENTA
========================================= */

app.use(
"/api/account",
accountRouter
);

/* =========================================
ADMINISTRACIÃ“N
========================================= */

app.use(
"/api/admin",
adminRouter
);

/* =========================================
TARJETAS
========================================= */

app.use(
"/api/card",
cardRouter
);

app.use(
"/api/support",
supportRouter
);

/* =========================================
API NO ENCONTRADA
========================================= */

app.use("/api", (req, res) => {

res.status(404).json({
    ok: false,
    error: "API route not found"
});

});

/* =========================================
ERRORES
========================================= */

app.use((err, req, res, next) => {

console.error(
    "Server error:",
    err
);

res.status(500).json({
    ok: false,
    error: "Internal server error"
});

});

/* =========================================
INICIAR SERVIDOR
========================================= */

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(
            `VeraTransfers ejecutándose en http://localhost:${PORT}`
        );
    });
}

module.exports = app;


