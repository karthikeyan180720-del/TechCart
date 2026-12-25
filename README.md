# AWS & DevOps E-Commerce Capstone Starter

This is a teaching application for the e-commerce capstone. It provides a product catalogue, customer registration/login, cart, order placement, order history and a basic admin order API.

## Important
- Use synthetic training data only.
- Do not use real payment-card data. Payment is intentionally simulated/not implemented.
- Set a strong JWT_SECRET in the runtime environment. Never commit secrets.
- For production, add HTTPS, rate limiting, CSRF protections appropriate to the chosen auth design, secure secret storage, backups, stronger admin provisioning and application security review.
- The app can send an order event to SQS when ORDER_QUEUE_URL is set. A separate Lambda consumer can publish an SNS notification.

## Local prerequisites
Node.js 22+, MySQL 8+, Docker (for container testing).

## Run locally
1. Create a MySQL database and run `schema.sql`.
2. Install dependencies: `npm install`
3. Set environment variables:
   - DB_HOST=127.0.0.1
   - DB_PORT=3306
   - DB_USER=ecommerce_user
   - DB_PASSWORD=your-local-password
   - DB_NAME=ecommerce
   - JWT_SECRET=replace-with-a-long-random-secret
   - PORT=3000
4. Run: `npm start`
5. Open: http://localhost:3000

## First admin
Register a user through the site. Then, in MySQL, promote the intended training admin:
`UPDATE users SET role='ADMIN' WHERE email='admin@example.com';`

## API
- GET /api/health
- GET /api/products
- POST /api/register {name,email,password}
- POST /api/login {email,password}
- POST /api/orders {items:[{productId,quantity}]} with `Authorization: Bearer <token>`
- GET /api/my-orders with bearer token
- GET /api/admin/orders with bearer token and ADMIN role

## Docker
`docker build -t ecommerce:1.0 .`
`docker run --rm -p 3000:3000 --env-file .env ecommerce:1.0`

The database must be reachable from the container. Do not put production secrets in the image.
\nCodePipeline automatic trigger test.
