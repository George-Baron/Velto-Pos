# Velto-POS API smoke test: register -> login -> set up -> sell -> reports, all over HTTP.
# Usage: start the API (npm run start:dev) in one terminal, then in another:
#   powershell -ExecutionPolicy Bypass -File .\scripts\smoke-test.ps1
param([string]$Base = 'http://localhost:3000')
$ErrorActionPreference = 'Stop'
$script:pass = 0; $script:fail = 0

function Check([string]$name, [bool]$ok, $detail = '') {
  if ($ok) { $script:pass++; Write-Host "  PASS  $name" -ForegroundColor Green }
  else { $script:fail++; Write-Host "  FAIL  $name   $detail" -ForegroundColor Red }
}
function Call([string]$method, [string]$path, $body = $null, [string]$token = '') {
  $headers = @{}
  if ($token) { $headers['Authorization'] = "Bearer $token" }
  $req = @{ Method = $method; Uri = "$Base$path"; Headers = $headers; ContentType = 'application/json' }
  if ($null -ne $body) { $req['Body'] = ($body | ConvertTo-Json -Depth 10 -Compress) }
  try { $r = Invoke-RestMethod @req; return @{ status = 200; body = $r; message = '' } }
  catch {
    $status = 0; try { $status = [int]$_.Exception.Response.StatusCode } catch { }
    $msg = $_.Exception.Message
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $msg = $_.ErrorDetails.Message }
    return @{ status = $status; body = $null; message = $msg }
  }
}
function Key { [guid]::NewGuid().ToString() }

Write-Host "`nVelto-POS smoke test against $Base`n"

Write-Host '1. Server'
$h = Call 'GET' '/health'
Check 'health endpoint answers and the database is reachable' ($h.status -eq 200 -and $h.body.status -eq 'ok') $h.message
if ($h.status -ne 200) { Write-Host 'The API is not running. Start it with: npm run start:dev' -ForegroundColor Yellow; exit 1 }

Write-Host '2. Register and log in'
$slug = 'smoke' + (Get-Random -Maximum 99999999)
$reg = Call 'POST' '/auth/register-company' @{ slug = $slug; name = 'Smoke Bakery'; industry = 'bakery'; email = "owner@$slug.test"; fullName = 'Smoke Owner'; password = 'a-long-password-123' }
Check 'company registered' ($reg.status -eq 200 -and $reg.body.companyId) $reg.message
$bad = Call 'POST' '/auth/login' @{ company = $slug; email = "owner@$slug.test"; password = 'wrong-password-123' }
Check 'wrong password is refused (401)' ($bad.status -eq 401)
$login = Call 'POST' '/auth/login' @{ company = $slug; email = "owner@$slug.test"; password = 'a-long-password-123' }
Check 'login returns a token' ($login.status -eq 200 -and $login.body.token) $login.message
$t = $login.body.token
$anon = Call 'GET' '/core/products'
Check 'no token is refused (401)' ($anon.status -eq 401)
$junk = Call 'GET' '/core/products' $null 'not-a-real-token'
Check 'forged token is refused (401)' ($junk.status -eq 401)

Write-Host '3. Company setup'
$seed = Call 'POST' '/admin/seed-default-chart' $null $t
Check 'default chart of accounts created' ($seed.status -eq 200) $seed.message
$set = Call 'POST' '/admin/settings' @{ allow_self_approval = $true; sales_tax_pct = '7.5' } $t
Check 'settings saved (VAT 7.5%)' ($set.status -eq 200 -and $set.body.sales_tax_pct -eq 7.5) $set.message
$unit = Call 'POST' '/core/units' @{ code = 'pc'; name = 'Piece' } $t
Check 'unit created' ($unit.status -eq 200 -and $unit.body.id) $unit.message
$br = Call 'POST' '/core/branches' @{ code = 'HQ'; name = 'Head Office' } $t
$wh = Call 'POST' '/core/warehouses' @{ branch_id = $br.body.id; code = 'W1'; name = 'Main Store' } $t
Check 'branch and warehouse created' ($br.status -eq 200 -and $wh.status -eq 200) "$($br.message) $($wh.message)"
$prod = Call 'POST' '/core/products' @{ code = 'SKU1'; name = 'Soda'; product_type = 'retail'; base_unit_id = $unit.body.id; retail_price = '150' } $t
Check 'product created' ($prod.status -eq 200 -and $prod.body.id) $prod.message
$dupe = Call 'POST' '/core/products' @{ code = 'SKU1'; name = 'Soda again'; product_type = 'retail'; base_unit_id = $unit.body.id } $t
Check 'duplicate product code is refused (409)' ($dupe.status -eq 409) $dupe.message
$list = Call 'GET' '/core/products?q=SKU' $null $t
Check 'product search finds it' ($list.status -eq 200 -and $list.body.total -eq 1) $list.message

Write-Host '4. Stock and a sale'
$mv = Call 'POST' '/inventory/movements' @{ productId = $prod.body.id; warehouseId = $wh.body.id; unitId = $unit.body.id; quantity = '100'; unitCost = '100'; type = 'receipt'; refType = 'smoke'; refId = '1'; idempotencyKey = (Key) } $t
Check 'opening stock of 100 received' ($mv.status -eq 200) $mv.message
$saleKey = Key
$saleBody = @{ warehouseId = $wh.body.id; idempotencyKey = $saleKey; lines = @(@{ productId = $prod.body.id; quantity = '2' }); payments = @(@{ method = 'cash'; amount = '322.50' }) }
$sale = Call 'POST' '/sales' $saleBody $t
Check 'sale of 2 posted (300.00 + 22.50 VAT = 322.50)' ($sale.status -eq 200 -and [decimal]$sale.body.total -eq 322.5 -and [decimal]$sale.body.cogs -eq 200) $sale.message
$again = Call 'POST' '/sales' $saleBody $t
Check 'the same request again is recognised, not repeated' ($again.status -eq 200 -and $again.body.duplicate -eq $true) $again.message
$wrongPay = Call 'POST' '/sales' @{ warehouseId = $wh.body.id; idempotencyKey = (Key); lines = @(@{ productId = $prod.body.id; quantity = '1' }); payments = @(@{ method = 'cash'; amount = '1' }) } $t
Check 'a payment that does not match the total is refused (400)' ($wrongPay.status -eq 400) $wrongPay.message
$over = Call 'POST' '/sales' @{ warehouseId = $wh.body.id; idempotencyKey = (Key); lines = @(@{ productId = $prod.body.id; quantity = '9999' }); payments = @(@{ method = 'cash'; amount = '1612338.75' }) } $t
Check 'selling more than is in stock is refused (409)' ($over.status -eq 409) $over.message

Write-Host '5. Reports from the ledger'
$val = Call 'GET' '/inventory/valuation' $null $t
Check 'stock value = 98 left x cost 100 = 9800.00' ($val.status -eq 200 -and [decimal]$val.body.total -eq 9800) $val.message
$tb = Call 'GET' '/reports/trial-balance' $null $t
Check 'trial balance balances' ($tb.status -eq 200 -and $tb.body.balanced -eq $true) $tb.message
$pl = Call 'GET' '/reports/profit-loss' $null $t
Check 'profit and loss: revenue 300, COGS 200, gross profit 100' ($pl.status -eq 200 -and [decimal]$pl.body.revenue -eq 300 -and [decimal]$pl.body.cogs -eq 200 -and [decimal]$pl.body.grossProfit -eq 100) $pl.message
$bs = Call 'GET' '/reports/balance-sheet' $null $t
Check 'balance sheet balances' ($bs.status -eq 200 -and $bs.body.balanced -eq $true) $bs.message
$low = Call 'GET' '/inventory/low-stock' $null $t
Check 'low-stock report answers' ($low.status -eq 200) $low.message

Write-Host "`nResult: $($script:pass) passed, $($script:fail) failed`n"
if ($script:fail -gt 0) { exit 1 }
