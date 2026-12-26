#!/usr/bin/env python3
"""Invalidate the session

POST /logout

Calls session/invalidate on the gateway first, then clears the local session
slot even if invalidation fails (matching the PWA).

Recorded response: output/logout.json
"""
import blu

result = blu.post("logout", {})
blu.show("Logout", result)
