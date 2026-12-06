# Lantern Desk — SQLite Persistent Edition

The same Lantern Desk application and interface, kept on SQLite, with explicit Azure App Service persistent-storage configuration.

## Features

- Admin login using credentials from environment variables.
- Protected dashboard, registration, QR verification, order records, delivery actions, and backups.
- Lantern Owner registration with required name and mobile number; email is optional.
- Phone numbers are normalized and unique in the SQLite database.
- A paid order is recorded automatically; no payment checkbox.
- Every registration gets a random unique voucher token and QR URL.
- WhatsApp Click to Chat (`wa.me`) opens a prepared message to the customer's number. The Lantern Owner/staff member taps **Send**. No WhatsApp API is used, and the QR image is not attached; the message contains the public voucher URL.
- Customer voucher page is public by design; staff/admin pages are protected.
- Scan a QR or paste its URL, verify the voucher, then mark delivery. The database permits only one successful redemption.
- SQLite database backup and JSON export in the admin panel.
- Local Docker bind mount and Azure App Service `/home/data` persistence.

## Important: what this persistence setup protects

Azure Linux custom containers have an ephemeral writable container layer. Lantern Desk writes its database to `/home/data/lantern.sqlite` on Azure App Service when persistent storage is enabled. Microsoft documents that writes under `/home` persist across App Service restarts and that Linux custom containers need `WEBSITES_ENABLE_APP_SERVICE_STORAGE=true` for this feature.

This protects against ordinary **container stops, restarts, and image redeployments**, as long as you keep the App Service persistent-storage setting enabled and do not delete the App Service storage share.

**SQLite limitation:** run this SQLite version as a single App Service instance. Do not scale the app out to multiple instances or run multiple app containers against the same SQLite file. SQLite is file-based and depends on filesystem locking. Microsoft specifically advises against using separately configured Azure Storage mounts for local databases such as SQLite. This project uses App Service's built-in `/home` persistence, not a custom Azure Files mount, but this is still not a high-availability database design. For business-critical zero-loss requirements, a managed database with backups/HA is safer. A persistent disk is not a substitute for an external backup.

Download a database backup after each business day and store it somewhere outside the App Service. The built-in backup screen is available at `/backup` after admin login.

## 1. Configure `.env` for local use

Extract the ZIP and open PowerShell in the project directory:

```powershell
Copy-Item .env.example .env
notepad .env
```

Set at least:

```dotenv
ADMIN_USERNAME=your-private-admin-name
ADMIN_PASSWORD=your-unique-password-at-least-12-characters
PUBLIC_BASE_URL=https://your-public-domain.example
WHATSAPP_DEFAULT_COUNTRY_CODE=94
DATA_DIR=./data
```

Replace the sample admin values. Do not leave the example `CHANGE_ME_...` password. `PUBLIC_BASE_URL` must be an HTTPS URL that the customer's phone can open. Do not use `localhost` or `127.0.0.1` there.

Keep `.env` private; it is excluded from the Docker image and source-control ignore rules.

## 2. Run locally on Windows

Use Node.js 22 or newer:

```powershell
npm install
npm start
```

Open <http://localhost:3000> and sign in using the admin credentials from `.env`.

For local Node.js execution, the database is created at:

```text
data/lantern.sqlite
```

Do not delete the `data` directory. Back up the SQLite database from the admin **Backup & data safety** page.

## 3. Run locally with Docker

The Docker Compose file mounts the host folder `./data` into `/app/data` in the container. This means the database stays on your Windows computer even when the container is stopped, removed, or recreated.

```powershell
Copy-Item .env.example .env
notepad .env
docker compose up --build -d
```

Open <http://localhost:3000>.

Useful commands:

```powershell
# Check the container
docker compose ps

# View logs
docker compose logs -f lantern-desk

# Stop the container without deleting orders
docker compose down

# Start it again
docker compose up -d
```

The local database remains in `.\data\lantern.sqlite` on your computer. **Never run `docker compose down -v` as a data-reset command, and do not delete the `data` folder.** This project uses a bind mount, so `docker compose down` does not remove the data directory.

## 4. Configure Azure App Service persistent storage

This project is intended for an Azure **Linux App Service running a custom Docker container**.

### Azure Portal settings

Open your App Service → **Settings → Environment variables → App settings**. Add or update:

| Name | Value |
|---|---|
| `WEBSITES_ENABLE_APP_SERVICE_STORAGE` | `true` |
| `DATA_DIR` | `/home/data` |
| `WEBSITES_PORT` | `3000` |
| `HOST` | `0.0.0.0` |
| `NODE_ENV` | `production` |
| `ADMIN_USERNAME` | Your private admin username |
| `ADMIN_PASSWORD` | Your private password (at least 12 characters) |
| `PUBLIC_BASE_URL` | `https://YOUR-APP.azurewebsites.net` or your HTTPS custom domain |
| `WHATSAPP_DEFAULT_COUNTRY_CODE` | `94` |

Save the settings. App Service restarts after app-setting changes. Do not store your `.env` file in the Docker image; configure production secrets in App Service settings.

### Or configure with Azure CLI from Windows PowerShell

Install Azure CLI, then sign in:

```powershell
az login
```

Run the included helper script:

```powershell
.\azure\configure-app-service-persistence.ps1 `
  -ResourceGroup "YOUR_RESOURCE_GROUP" `
  -AppName "YOUR_APP_SERVICE_NAME"
```

The script sets `WEBSITES_ENABLE_APP_SERVICE_STORAGE=true`, `DATA_DIR=/home/data`, `WEBSITES_PORT=3000`, `HOST=0.0.0.0`, and `NODE_ENV=production`. You must still add `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `PUBLIC_BASE_URL`, and `WHATSAPP_DEFAULT_COUNTRY_CODE` in App Service settings.

You can inspect the non-secret storage settings with:

```powershell
az webapp config appsettings list `
  --resource-group "YOUR_RESOURCE_GROUP" `
  --name "YOUR_APP_SERVICE_NAME" `
  --query "[?name=='WEBSITES_ENABLE_APP_SERVICE_STORAGE' || name=='DATA_DIR' || name=='WEBSITES_PORT'].{name:name,value:value}" `
  --output table
```

### How the application stores the Azure database

On Azure, the application detects the App Service environment and defaults to `/home/data` if `DATA_DIR` is omitted. It also refuses to start when `WEBSITES_ENABLE_APP_SERVICE_STORAGE` is not `true`, preventing a silent fallback to the disposable container filesystem.

The SQLite file is:

```text
/home/data/lantern.sqlite
```

The app uses SQLite rollback-journal mode (`DELETE`) on Azure rather than WAL, and `synchronous=FULL`. This avoids WAL's shared-memory coordination requirement. It does not remove the need for filesystem locking, so keep the app at **one instance**.

### Do not scale out

In App Service → **Scale out**, keep the instance count at **1**. Do not run a staging slot and production slot against the same SQLite file simultaneously. One running application instance should be the only process writing to this database.

### Verify persistence after deployment

1. Deploy the updated Docker image.
2. Open `https://YOUR-APP.azurewebsites.net/healthz`. Expected response: `{"status":"ok"}`.
3. Sign in and open **Backup & data safety**. The page should show `/home/data/lantern.sqlite` as the storage location.
4. Create a test voucher (not a real sale) and confirm it appears under Records.
5. Restart the App Service from Azure Portal.
6. Sign in again and confirm the same voucher remains in Records.

The application logs the database path during startup. In Azure container logs it should show `/home/data/lantern.sqlite`.

## 5. Deploy the Docker image to Docker Hub

From the project directory:

```powershell
docker login
docker build -t YOUR_DOCKERHUB_USERNAME/lantern:latest .
docker push YOUR_DOCKERHUB_USERNAME/lantern:latest
```

Configure App Service to use that image. Keep `WEBSITES_PORT=3000` in App Service settings.

## 6. Existing orders: back up before replacing the old image

Before deploying this version over an existing Lantern Desk app:

1. Sign in to the currently running app.
2. Open **Backup & data safety** and download the full SQLite backup.
3. Save it outside Azure.
4. Enable App Service persistent storage and set `DATA_DIR=/home/data`.
5. Stop the app while transferring the old database backup into `/home/data/lantern.sqlite` using the App Service Kudu/SSH file tools.
6. Deploy the updated image and start the app.
7. Check that the previous orders appear before accepting new customer registrations.

Do not overwrite `lantern.sqlite` while the application is running. If the old app's database was only in its disposable container filesystem and the container has already been replaced, enabling persistence cannot recover it. The backup downloaded before replacement is the migration copy.

## 7. Customer registration rules

- Lantern Owner name is required.
- Mobile number is required and unique.
- Email is optional.
- Sri Lankan local numbers are normalized using country code `94` by default. For example, `0771234567`, `+94771234567`, and `94771234567` resolve to the same stored number.
- Unique phone enforcement is done by a SQLite unique index, not just browser validation.
- New paid orders are recorded automatically; there is no payment checkbox.
- A QR voucher URL is created and WhatsApp Click to Chat is prepared for every registration.

## 8. WhatsApp and QR flow

1. Register the Lantern Owner after payment.
2. The app saves the order to SQLite first.
3. The app creates a QR containing `PUBLIC_BASE_URL/v/<random-token>`.
4. The voucher screen provides **Open WhatsApp & send voucher**. WhatsApp opens with the phone number and message prefilled.
5. Staff reviews it and presses **Send**. There is no WhatsApp API and no automatic send.
6. The customer opens the link to display the QR voucher.
7. Staff scans it from **Verify & deliver** and marks the lantern delivered.

The QR image is not attached to the WhatsApp message; the customer receives a link to the public voucher page. The URL must be accessible from the customer's phone.

## 9. One-time delivery protection

The delivery operation runs in a SQLite transaction and only changes a voucher from `PENDING` to `DELIVERED`. A second attempt is rejected. Do not run multiple app instances against the same SQLite database.

## 10. Backups and restore

- Download the SQLite backup after every business day and place a copy on another computer, USB drive, or secure cloud storage.
- The JSON export is useful for viewing/referencing records, but the SQLite backup is the complete database including sessions, indexes, and schema.
- Never copy the live SQLite database file while it is being written. Use **Download full SQLite backup** in the application.
- To restore: stop the app, preserve the current database, replace `/home/data/lantern.sqlite` (Azure) or `data/lantern.sqlite` (local) with the backup, and start the app.
- Persistent storage does not protect against deletion of the App Service, its storage share, accidental deletion, or all forms of corruption. Keep external backups.

## Main routes

- `/login` — admin sign-in
- `/` — protected dashboard
- `/register` — paid sale registration and QR issuance
- `/verify` — protected QR verification and delivery
- `/orders` — protected searchable records
- `/orders/:id/voucher` — protected voucher, PNG download, and WhatsApp link
- `/v/:token` — public customer voucher
- `/backup` — protected backup page
- `/healthz` — minimal health check

## Project structure

```text
lantern-desk-sqlite-persistent/
├── azure/
│   └── configure-app-service-persistence.ps1
├── data/                       # Local/Docker SQLite database
├── public/
│   ├── css/style.css
│   └── js/
├── scripts/
│   └── backup-sqlite.ps1
├── views/                      # EJS screens and partials
├── server.js
├── package.json
├── Dockerfile
├── compose.yaml
├── .env.example
└── README.md
```
