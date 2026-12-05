import urllib.request, json
resp = urllib.request.urlopen('http://localhost:3001/api/agents', timeout=10)
data = json.load(resp)
for a in data:
    print(f'{a["agentId"]}: engine={a.get("engine")} simulated={a.get("simulated")} model={a["model"]["modelName"]} status={a["status"]}')