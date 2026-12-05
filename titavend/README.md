# TiTaVEND web server

TiTaVEND moves the Excel tool-vending workbook onto a small web server that runs on one PC in the shop.
Every PC, tablet or phone on the shop network opens it in a browser, and everyone sees the same live stock.

* **Nothing to install except Python.** It uses only the standard Python library: no pip, no internet, no database server.
* **Your Excel data comes across in one step.** `import_from_excel.bat` reads the TitaVend `.xlsm` workbook (tools, pictures, stock, book-outs, receipts, prices, orders, quotes, logins and users) and checks every bin's stock on hand against Excel before it saves anything.
* **No shop data is kept in the code repository.** The database, tool pictures and backups live only in `data\` on the server PC (ignored by git).
* TiTaVEND is a separate program from the job tracker in the folder above. The two are linked by the PCC: the job tracker prints the QR codes (job card and employee badge, see `../docs/QR-CODES.md`) and TiTaVEND reads them.

---

## 1. Install (and later updates)

1. Copy the whole unzipped `TitaVend` folder to the PC that will host it, for example the store PC. That PC must stay on during shifts.
2. Double-click **`Install or Update TitaVend.bat`** and say **Yes** when Windows asks for administrator rights. The installer:
   * **Checks for Python 3.9 or newer.** If one is already installed, it is used as it is and nothing is installed. If not, Python 3.12 is installed for all users. It first uses a `python-3…-amd64.exe` placed in the `installer` folder (for PCs without internet), then winget, then a download from python.org.
   * **Copies TiTaVEND** to `C:\TitaVend`. A package without a `data\` folder (like this repository) starts with an empty database: import the Excel file next (section 2).
   * **Opens the firewall** port (8080) for the local network only.
   * **Sets TiTaVEND to start with Windows.** It runs in the background, even with nobody logged in, and restarts itself if it ever stops.
   * **Adds a TiTaVEND shortcut** to the desktop, starts TiTaVEND and opens it in the browser.
3. Other PCs and tablets open **http://PC-NAME:8080**. The installer prints the exact addresses at the end.

Log in with the same username and PIN you used in Excel.

### Updating to a new version
Unzip the new version anywhere and run **`Install or Update TitaVend.bat`** again. On an update the installer:
* **Never uninstalls or reinstalls Python** or anything else. It finds the Python already there and uses it.
* **Never touches your data.** The database, tool pictures, backups and `config.json` are kept exactly as they are; only program files are replaced.
* **Backs up the database first** (`data\backups\…-preupdate.db`) and stops if that backup fails.
* Stops TiTaVEND, replaces the program files, adds any new database columns in place, and starts it again.
* Leaves the start-up task and firewall rule as they are if they're already correct.

What happened is written to `C:\TitaVend\install.log`. The installed version is shown under **Admin → Backups & system**.

Options (run from PowerShell as administrator): `installer\install.ps1 -InstallDir D:\TitaVend`, `-NoAutostart`, `-NoStart`.

## 2. Switching over from Excel (cut-over day)

Import the Excel file on the day you switch, so nothing booked in Excel is missed. (To try TiTaVEND out first, import a copy on a test PC and throw that database away afterwards: its book-outs can't be deleted.) On the day you switch:

1. Ask everyone to stop using the Excel file. Close it on all PCs.
2. Stop TiTaVEND: in Task Scheduler, right-click **TitaVend** and choose End, or close the black window if you started it by hand.
3. If you tried TiTaVEND on this PC, rename the `data` folder to `data_trial` so the trial database is kept, not deleted. (An empty database made by the installer is simply replaced.)
4. In `C:\TitaVend`, drag the latest `.xlsm` file onto **`import_from_excel.bat`**. It reads the Excel file without changing it, builds a fresh database, and **checks every bin's stock against Excel**. If even one bin does not match, it cancels the import and saves nothing.
5. Start TiTaVEND again: in Task Scheduler, right-click **TitaVend** and choose Run, or restart the PC. Keep the Excel file read-only as your archive.

The import refuses to overwrite a database that already exists, so live data can't be wiped by accident.

---

## 3. Roles, permissions and auto log-out

Set these up in **Admin → Roles & permissions**. There is one column per role: tick what the role may do and set its **auto log-out** time (0 = never). To move a person to another role, use **Admin → Users**: pick the role in the list and it saves straight away.

| Role (built in) | Auto log-out | Can do (default) |
|---|---|---|
| **Machinist** (was "User") | 15 min | Book out and return, usage reports. **Sees no money at all** |
| **Programmer** | never | Book out, reports, trends, request orders. No money |
| **Supervisor** (was "Sup") | never | Adds prices and values, adding/copying tools, monthly report |
| **Stores** | never | Everything about stock and orders: edit tools, receive, stock take, approve and place orders, set the budget |
| **Management** | never | Budget page, prices, reports, and the **management signature** on orders when the budget is tight. Can't book out or edit stock |
| **Admin** | never | Everything, including users, roles, settings and backups |

You can add your own roles (e.g. Quality) and change any tick. Built-in roles can be changed but not deleted.

**Set up each PC once** (log in as admin on that PC, **Admin → This PC**):

| PC | How tools are booked out | Logged in |
|---|---|---|
| **Stores PC** | Scan the **job card QR**, then the tools. Scanning another job card switches to that job. The job card clears itself after 10 minutes without a scan (Admin → Settings), so tools never land on the previous job. | Always (Stores role) |
| **Lookup PC** (when stores isn't there) | 1. Scan the **job card QR**. 2. Scan your **employee badge QR**. 3. Scan the tools. Press **Done**, or it logs out after 3 minutes untouched. The next person can simply scan their badge. | Only while booking out |
| **Office, programming, management PCs** | No scanner needed: log in with name and PIN as usual. | Follows the role |

**Both QR codes come from the job tracker; TiTaVEND only reads them.**
* Job card: the QR in the top-left corner of the routing cover (`PCC:<pcc>;PO:<po>`). It fills in the job card and PO.
* Employee badge: printed from the job tracker's **Badges** page, under "Employee QR badges" (`EMP:<employee number>`). In TiTaVEND, **Admin → Users → Edit**, type or scan the person's **employee no.** once to link the badge to them.
* A badge only lets a person **book out and look up tools**: no prices, orders or admin, whatever their role. Anything else needs their name and PIN.

**Signing off quotes** is done on the programming and management PCs with the normal PIN log-in. The sign-off window asks for **your PIN again** as your signature. This can be turned off under Admin → Settings.

Prices are removed **on the server** for anyone without "See prices", so they can't be found in the browser or in a CSV export either.

## 4. Daily use

* **Find tool**: the Stock page, and the **🔍 Find tool** button on the book-out screen, work like the slicers on the old DATA page. Tick any mix of Type, Section, Size, Description, Manufacturer, Material (ISO), Drawer and Supplier. Every list only shows what is still available, with counts, and the free-text search box works on top of the filters. Filters stay set until you press **Clear all**.
* **Copy to new tool** (on any tool's details): opens a new-tool form already filled in from that tool. Bin number, barcode and location start empty so they can't be duplicated. If the supplier link is copied unchanged, the new tool is flagged "check link" until someone updates it, because copied links are how wrong links got into the Excel file.
* **Book out** (the main screen): enter the job card and PO once. They stay filled in until you log out. Then scan. The tool appears with its picture, drawer and location. Press **Enter** or **BOOK OUT**. A barcode scanner works anywhere on the screen.
* **Made a mistake?** Press **Undo** on the green message or in "My last transactions". Undo is allowed for 15 minutes; after that, ask an admin.
* **Trends** shows the tools used most and what is rising or falling compared with the period before, and how many weeks the stock will last. It also flags what will **run out before a re-order would arrive**, stock not used for 6 months (money tied up), usage per tool type per month, and the job cards that used the most tooling. Each tool's details also show a 6-month usage graph.
* **Reorder → Order planner** (for a budget). Enter what you can spend. Tools are ranked by urgency: empty ones that get used first, then those that will run out before a new order arrives (using the supplier's *real* lead time from your order history), then those below minimum. The money goes, in this order:
  1. bring every tool back to its **minimum**;
  2. buy enough for the next few weeks of **use** (Admin → Settings → "cover weeks");
  3. only if you tick the box, fill up to **max**.

  Anything that doesn't fit stays at 0 and is marked "over budget", so nothing is forgotten. You can change any quantity; the total updates as you type. Then press **Send for quotes**.
* **Budget page** (people with "See prices"): a gauge of **what's left this month**, a spending-through-the-month chart against an even pace, the last 12 months side by side, spend per supplier, every approved line, and what is waiting for management. **Print summary** gives a one-page sheet for a meeting. ◀ ▶ moves between months. The default is **R 180,000 a month**; an admin can change one month with **Set budget**, or the default under Admin → Settings.
* **Quote requests and the two signatures.** Each "Send for quotes" from the planner is one **quote request** card. Stores enters the quote prices; then **whoever asked for the quote approves it**, looking at the card's total. In a normal month that one signature is enough.
  When approving would leave **less than R 50,000** in the month (Admin → Settings → "management threshold"; quotes already waiting for management count too), the approval becomes the **team signature** and the card moves to **Orders → Management sign-off**. A person with the Management role (or "Approve when budget is tight") then signs off, and it must be **a different person** from the one who signed for the team. Management can lower quantities (the rest stays as a new request) or press **Not now** to send it back. Stores can't place an order for an unsigned line in this zone. The timeline on each line shows both signatures.
  Red numbers on **Orders** and **Budget** in the menu show what is waiting for you.
* **Orders** follows the steps *Requested → Quoted → Approved → On order → Received*:
  * **Approve less than asked:** lower the quantity in the approve window. It shows the cost and the budget left as you type. The rest is kept as a new request ("rest of #12"), so it can be ordered next month.
  * **Place an order:** tick the approved lines that went on one PO and enter the PO number once. The expected date is filled in from that supplier's usual lead time.
  * **On order** lists everything outstanding, soonest expected first. **Late** lines are red. Received bars show progress.
  * **Deliveries by PO:** one card per PO with its progress. **Receive delivery** lists every open line on that PO; type what actually arrived. Short deliveries stay "part received" until the rest comes, or you **Close short**.
  * Click any line for its **timeline**: requested, quoted, approved, ordered, each receipt, and when it was filled.
  * **Suppliers** shows average days to deliver, on-time %, how many are late now and how many were closed short.
  * The 29 old orders from Excel that are still open show as late. Tick them under *On order* and use **Close short** or **Cancel** for any that will never come.
* **Reports** has tools used per job card (the old PCC sheet), per PO, and per person; a full transaction log; and the **monthly stock report for the auditor** (opening, received, issued, adjustments, closing and value), with CSV export.

## 5. Why the data is safe

* **Proper database (SQLite) on a local disk.** Every save is all-or-nothing, and the WAL journal plus full sync mean a power cut cannot leave half-written data. Keep the live database off a network drive such as U:. Network drives are where databases get corrupted. Send the *backups* to the network drive instead.
* **A ledger, not a typed-in stock figure.** Stock on hand is always the sum of every movement. History rows can't be edited or deleted; the database itself blocks it. Mistakes are fixed with a reversing entry, so the audit trail stays complete.
* **Two people can't take the last tool.** Book-outs are locked one at a time, and a second request for the last item is refused with "not enough stock".
* **Automatic backups** every 4 hours, plus one when the server stops. The last 42, plus one per day for 60 days, are kept in `data\backups`. To keep a copy off this PC, set `"backup_dir"` in `config.json` to a network folder. Use the full network path, for example `"\\\\SERVER\\Share\\TitaVend-Backups"`, not a drive letter like U:. When TiTaVEND auto-starts at boot it runs as the system account, and that account can't see mapped drive letters. Admins can also take a backup and download it from **Admin → Backups**.
* **Nothing from Excel was thrown away.** Every row of every sheet (except the plain-text passwords) is stored word for word in the `excel_archive` table. **Admin → Backups & system** can export any table to CSV for Excel.
* **PINs are stored as salted hashes**, not as plain text like the Excel Users sheet.
* Every change to tools, prices, orders and users is written to the **Audit log**, with who did it and when.

### Restoring a backup
Stop the server. Rename `data\titavend.db` to `titavend-broken.db`. Copy the backup file you want into `data\` and rename it `titavend.db`. Start the server again.

## 6. Settings

**Admin → Settings** (stored in the database): shop name, whether job card and PO are compulsory, undo time, currency, default supplier lead time, weeks of cover to plan for, days of history for trends, the default monthly budget (180,000) and the management threshold (50,000).

**`config.json`** (on the server PC, restart after changing) holds machine settings: `port`, `backup_dir`, `backup_every_hours` and how many backups to keep.

## 7. Data clean-up done during import

The import runs `cleanup.py` after checking stock. It changes descriptive fields only; stock, history and tool names are never touched. Every change is in the Audit log with the old value, and the original Excel rows are kept in `excel_archive`.

* **Supplier links:** every link was checked against its tool's barcode or part number. **25 were pointing at the wrong item** and were corrected. Most were ISCAR, Seco or Guehring links to the neighbouring grade or size, probably copied from the row above. Rows 11838–11842 had Max/Min pasted one column too far right in Excel, so their link cell held a number; those links were cleared. **11 need a person to check** (Stock → "links to check").
* **Grooving inserts:** 89 inserts spread over 7 types (GROOVING INSERTS / INT / EXT / FACE / PART-GROOVE / PARTING / GROOVING INSERT) are now one type, **GROOVING INSERTS**:
  * **Section** = where it cuts, plus the profile: `EXT - SQUARE`, `EXT - FULL RADIUS`, `INT - SQUARE`, `INT - FULL RADIUS`, `INT - ANGLED`, `FACE - SQUARE`, `FACE - FULL RADIUS`, `INT/EXT - …`, `PART-OFF`, `PART-OFF - ANGLED`.
  * **Size** = width, corner radius, angle and hand, written the same way every time: `W2.00 R0.20`, `W0.70 R0.05 15°`, `W1.00 R0.05 LH`. It sorts by width.
  * The supplier codes (tool names) were not changed. GIQR 8-MT-0.05 was left alone because it is a threading insert, not a grooving insert. PICCO "GROVING" sections were re-spelled.
* **Drawer letter** is always taken from the location, as the Excel formula did. Three rows had a stale drawer letter.

To skip the clean-up on an import: `python migrate_from_excel.py file.xlsm --no-cleanup`.

## 8. Things to do soon

* **Roles and PCs:** in Admin → Users, give the managers the **Management** role, the store people **Stores** and the programmers **Programmer**, and fill in everyone's **employee no.** (for their badge). Then set the stores PC and the lookup PC under Admin → This PC, and print the employee badges from the job tracker's Badges page.

* **PINs:** everyone's Excel PIN still works. Many of them look like birth dates, so ask people to change theirs: click your name at the top right.
* Three bins (11005, 11030, 11031) appear in Stock IN only as price records and were not in the catalogue. They were added as *inactive*. Edit or ignore them.
* Bin 11934 is on the Stock sheet but not in DATA, so it was created from the Stock sheet. Add its details under **Stock → Edit tool**.
* The Excel "email quote request through Outlook" button is replaced by **Orders → Export CSV / Print**. A server can't safely drive Outlook on someone's PC.

## Files

```
Install or Update TitaVend.bat   run this to install or update
installer\install.ps1   what the installer does (readable)
VERSION                 version number of this package
start_titavend.bat      run TiTaVEND by hand in a window (to see errors)
server.py               the web server and all the rules
db.py                   database layout and safety rules
migrate_from_excel.py   Excel → database import with stock check
cleanup.py              link fixes and grooving tidy-up (runs during import)
xlsx_reader.py          reads .xlsx/.xlsm without Excel installed
static\                 the web pages
data\titavend.db        YOUR DATA (back this up)
data\images\            tool pictures
data\backups\           automatic backups
```
