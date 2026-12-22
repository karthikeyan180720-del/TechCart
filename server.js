const express = require("express");
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const path = require("path");
const { SQSClient, SendMessageCommand } = require("@aws-sdk/client-sqs");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const required = ["DB_HOST", "DB_USER", "DB_PASSWORD", "DB_NAME", "JWT_SECRET"];
for (const key of required) {
  if (!process.env[key]) console.warn(`WARNING: ${key} is not set`);
}
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
   ssl: process.env.DB_SSL === "true" ? { ca: require("fs").readFileSync(path.join(__dirname, "rds-ca-bundle.pem")), rejectUnauthorized: true } : undefined
});
const sqs = new SQSClient({ region: process.env.AWS_REGION || "ap-south-1" });

function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Please log in first." });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Session expired. Please log in again." });
  }
}

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch (e) {
    console.error(e);
    res.status(503).json({ status: "error", database: "unavailable" });
  }
});

app.get("/api/products", async (_req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, name, description, price, image_url, stock FROM products WHERE active=1 ORDER BY id"
    );
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Could not load products." });
  }
});

app.post("/api/register", async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password || password.length < 8)
    return res.status(400).json({ error: "Name, email and password (8+ characters) are required." });
  try {
    const hash = await bcrypt.hash(password, 12);
    const [result] = await pool.execute(
      "INSERT INTO users (name,email,password_hash) VALUES (?,?,?)",
      [name.trim(), email.trim().toLowerCase(), hash]
    );
    res.status(201).json({ message: "Account created. Please log in.", userId: result.insertId });
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "Email is already registered." });
    console.error(e);
    res.status(500).json({ error: "Registration failed." });
  }
});

app.post("/api/login", async (req, res) => {
  const { email, password } = req.body || {};
  try {
    const [rows] = await pool.execute(
      "SELECT id,name,email,password_hash,role FROM users WHERE email=? LIMIT 1",
      [(email || "").trim().toLowerCase()]
    );
    if (!rows.length || !(await bcrypt.compare(password || "", rows[0].password_hash)))
      return res.status(401).json({ error: "Invalid email or password." });
    const user = rows[0];
    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role },
      process.env.JWT_SECRET, { expiresIn: "8h" }
    );
    res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Login failed." });
  }
});

app.post("/api/orders", auth, async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: "Cart is empty." });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let total = 0;
    const verified = [];
    for (const item of items) {
      const id = Number(item.productId), qty = Number(item.quantity);
      if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 20)
        throw new Error("Invalid cart item.");
      const [rows] = await conn.execute(
        "SELECT id,name,price,stock FROM products WHERE id=? AND active=1 FOR UPDATE", [id]
      );
      if (!rows.length || rows[0].stock < qty) throw new Error("Product unavailable or insufficient stock.");
      const product = rows[0];
      total += Number(product.price) * qty;
      verified.push({ productId: id, name: product.name, price: Number(product.price), quantity: qty });
    }
    const [orderResult] = await conn.execute(
      "INSERT INTO orders (user_id,total_amount,status) VALUES (?,?,?)",
      [req.user.id, total.toFixed(2), "PLACED"]
    );
    for (const item of verified) {
      await conn.execute(
        "INSERT INTO order_items (order_id,product_id,product_name,unit_price,quantity) VALUES (?,?,?,?,?)",
        [orderResult.insertId, item.productId, item.name, item.price, item.quantity]
      );
      await conn.execute("UPDATE products SET stock=stock-? WHERE id=?", [item.quantity, item.productId]);
    }
    await conn.commit();

    if (process.env.ORDER_QUEUE_URL) {
      try {
        await sqs.send(new SendMessageCommand({
          QueueUrl: process.env.ORDER_QUEUE_URL,
          MessageBody: JSON.stringify({ orderId: orderResult.insertId, userId: req.user.id, total })
        }));
      } catch (queueError) {
        console.error("Order saved, but SQS message failed:", queueError);
      }
    }
    res.status(201).json({ orderId: orderResult.insertId, total: total.toFixed(2), status: "PLACED" });
  } catch (e) {
    await conn.rollback();
    console.error(e);
    res.status(400).json({ error: e.message || "Could not place order." });
  } finally {
    conn.release();
  }
});

app.get("/api/my-orders", auth, async (req, res) => {
  try {
    const [orders] = await pool.execute(
      "SELECT id,total_amount,status,created_at FROM orders WHERE user_id=? ORDER BY id DESC",
      [req.user.id]
    );
    for (const order of orders) {
      const [items] = await pool.execute(
        "SELECT product_name,unit_price,quantity FROM order_items WHERE order_id=?", [order.id]
      );
      order.items = items;
    }
    res.json(orders);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Could not load orders." });
  }
});

app.get("/api/admin/orders", auth, async (req, res) => {
  if (req.user.role !== "ADMIN") return res.status(403).json({ error: "Admin access required." });
  try {
    const [rows] = await pool.query(
      "SELECT o.id,o.total_amount,o.status,o.created_at,u.name,u.email FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.id DESC"
    );
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Could not load admin orders." });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => console.log(`E-commerce app listening on ${port}`));
