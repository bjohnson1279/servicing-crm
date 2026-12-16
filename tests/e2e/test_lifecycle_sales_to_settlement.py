import pytest
import httpx
import uuid
from tests.conformance.comparator import normalize_response


@pytest.mark.asyncio
async def test_full_business_lifecycle(api_client: httpx.AsyncClient, seed_data: dict):
    """
    Executes a complete, ID-linked 6-stage operational lifecycle across the CRM:
    1. Sales Canvassing (Pin Drop)
    2. Service Agreement Generation & E-Signature
    3. Inventory Setup, Job Provisioning & Auto-Scheduling
    4. Field Execution (Clock-In, Chemical Application Logging, Clock-Out) & EPA Verification
    5. Invoicing, Payment Capture & Financial Report Verification
    6. AI Pest Risk Recalculation & Heatmap Verification
    """
    test_run_id = str(uuid.uuid4())[:8]
    customer_id = seed_data["customerId"]
    property_id = seed_data["propertyId"]

    # Stage 1: Sales Canvassing - Create SOLD Canvass Pin
    pin_payload = {
        "salesRepId": str(uuid.uuid4()),
        "lat": 39.7817,
        "lng": -89.6501,
        "status": "SOLD",
        "notes": f"D2D closed deal during test run {test_run_id}",
    }
    pin_resp = await api_client.post("/api/v1/sales/pins", json=pin_payload)
    assert pin_resp.status_code in [200, 201], f"Pin drop failed: {pin_resp.text}"
    pin_data = normalize_response(pin_resp.json())
    assert pin_data.get("id"), "Canvass pin response missing id"

    # Stage 2: Service Agreement Generation & E-Signature
    agreement_resp = await api_client.post(
        "/api/v1/agreements/generate",
        json={
            "customerId": customer_id,
            "propertyId": property_id,
            "serviceName": f"Quarterly Perimeter Shield ({test_run_id})",
            "cadence": "QUARTERLY",
            "price": 175.0,
        },
    )
    assert agreement_resp.status_code in [200, 201], f"Agreement generation failed: {agreement_resp.text}"
    agreement_data = normalize_response(agreement_resp.json())
    agreement_id = agreement_data.get("id")
    assert agreement_id, "Agreement response missing id"

    sign_resp = await api_client.post(
        f"/api/v1/agreements/{agreement_id}/sign",
        json={
            "signerName": f"E2E Customer {test_run_id}",
            "signatureData": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        },
    )
    assert sign_resp.status_code in [200, 201], f"Agreement signing failed: {sign_resp.text}"
    signed_data = normalize_response(sign_resp.json())
    signed_status = str(signed_data.get("status", "")).upper()
    assert signed_status in ("SIGNED", "ACTIVE", "COMPLETED") or signed_data.get("signedAt") or signed_data.get("contractId")

    # Stage 3: Inventory Item + Job Creation + Auto-Scheduling
    inv_payload = {
        "name": f"Bifenthrin 0.06% Barrier - Test {test_run_id}",
        "sku": f"CHEM-BIF-{test_run_id.upper()}",
        "quantity": 100,
        "minimumThreshold": 20,
        "unitCost": 45.0,
        "location": "Warehouse Bin A-1",
    }
    inv_resp = await api_client.post("/api/v1/inventory/items", json=inv_payload)
    assert inv_resp.status_code in [200, 201], f"Inventory item creation failed: {inv_resp.text}"
    inv_item = normalize_response(inv_resp.json())
    inventory_item_id = inv_item.get("id")
    assert inventory_item_id, "Inventory item response missing id"

    job_resp = await api_client.post(
        "/api/v1/jobs",
        json={
            "customerId": customer_id,
            "propertyId": property_id,
            "status": "scheduled",
            "notes": f"Initial treatment for agreement {agreement_id}",
        },
    )
    assert job_resp.status_code in [200, 201], f"Job creation failed: {job_resp.text}"
    job_data = normalize_response(job_resp.json())
    job_id = job_data.get("id")
    assert job_id, "Job response missing id"

    auto_sched_resp = await api_client.post("/api/v1/dispatch/auto-schedule")
    assert auto_sched_resp.status_code == 200, f"Auto-schedule call failed: {auto_sched_resp.text}"

    # Stage 4: Field Execution (Clock-In, Chemical Application Log, Clock-Out) & EPA Report
    clock_in_resp = await api_client.post(f"/api/v1/jobs/{job_id}/clock-in", json={})
    assert clock_in_resp.status_code == 200, f"Clock-in failed: {clock_in_resp.text}"

    chem_resp = await api_client.post(
        f"/api/v1/jobs/{job_id}/chemical-logs",
        json={
            "inventoryItemId": inventory_item_id,
            "chemicalName": inv_payload["name"],
            "quantityUsed": 2.5,
            "unit": "oz",
            "epaRegistrationNumber": "EPA-REG-9999",
        },
    )
    assert chem_resp.status_code in [200, 201], f"Chemical log creation failed: {chem_resp.text}"

    clock_out_resp = await api_client.post(f"/api/v1/jobs/{job_id}/clock-out", json={})
    assert clock_out_resp.status_code == 200, f"Clock-out failed: {clock_out_resp.text}"

    epa_resp = await api_client.get("/api/v1/inventory/epa-report")
    assert epa_resp.status_code == 200, f"EPA report failed: {epa_resp.text}"
    epa_data = normalize_response(epa_resp.json())
    assert "totalApplications" in epa_data, f"Unexpected EPA report shape: {epa_data}"
    assert int(epa_data["totalApplications"]) >= 1, "Expected at least 1 logged chemical application in EPA report"

    # Stage 5: Invoicing & Payment Settlement
    invoice_resp = await api_client.post(
        "/api/v1/finance/invoices",
        json={
            "jobId": job_id,
            "customerId": customer_id,
            "totalAmount": 175.0,
            "status": "unpaid",
        },
    )
    assert invoice_resp.status_code in [200, 201], f"Invoice creation failed: {invoice_resp.text}"
    invoice_data = normalize_response(invoice_resp.json())
    invoice_id = invoice_data.get("id")
    assert invoice_id, "Invoice response missing id"

    payment_resp = await api_client.post(
        "/api/v1/finance/payments",
        json={
            "invoiceId": invoice_id,
            "customerId": customer_id,
            "amount": 175.0,
            "method": "CARD",
        },
    )
    assert payment_resp.status_code in [200, 201], f"Payment capture failed: {payment_resp.text}"
    payment_data = normalize_response(payment_resp.json())
    assert payment_data.get("id") or payment_data.get("status"), "Payment response missing confirmation fields"

    fin_resp = await api_client.get("/api/v1/finance/report")
    assert fin_resp.status_code == 200, f"Financial report failed: {fin_resp.text}"
    fin_data = normalize_response(fin_resp.json())
    assert isinstance(fin_data, dict), "Financial report must return a JSON object"

    # Stage 6: AI Pest Risk Feedback Loop - Recalculate & Verify Heatmap
    recalc_resp = await api_client.post("/api/v1/analytics/pest-risk/recalculate")
    assert recalc_resp.status_code == 200, f"Pest risk recalculation failed: {recalc_resp.text}"

    heatmap_resp = await api_client.get("/api/v1/analytics/pest-risk/heatmap")
    assert heatmap_resp.status_code == 200, f"Pest risk heatmap failed: {heatmap_resp.text}"
    heatmap_data = normalize_response(heatmap_resp.json())
    assert isinstance(heatmap_data, list), "Heatmap points should be a list"
    assert len(heatmap_data) >= 1, "Expected at least 1 property in pest risk heatmap after recalculation"
