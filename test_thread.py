import urllib.request, json, time

# Start a thread
req = urllib.request.Request('http://localhost:3001/api/messages',
    data=json.dumps({'message': 'CTO, ask frontend-engineer to write a simple React button component'}).encode(),
    headers={'content-type': 'application/json'},
    method='POST')
resp = urllib.request.urlopen(req, timeout=10)
result = json.load(resp)
thread_id = result['threadId']
print(f'Started thread: {thread_id}')

# Wait for completion
for i in range(30):
    time.sleep(2)
    resp = urllib.request.urlopen(f'http://localhost:3001/api/threads/{thread_id}', timeout=10)
    thread = json.load(resp)
    print(f'  Status: {thread["status"]}')
    if thread['status'] in ('completed', 'partial_completion'):
        break

print(f'Final status: {thread["status"]}')
print(f'Final reply: {thread.get("finalReply", "")[:200]}')
print('Hops:')
for h in thread['hops']:
    print(f'  {h["seq"]}. {h["from"]} -> {h["to"]} [{h["status"]}] engine={h.get("engine","?")} tokens={h.get("tokens",0)}')
    if h.get('error'):
        print(f'     ERROR: {h["error"]}')
    if h.get('response'):
        print(f'     RESPONSE: {h["response"][:150]}')