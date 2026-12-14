# RB WhatsApp Manager API

Authenticated endpoints accept the HTTP-only dashboard session or `x-api-key` / `Authorization: Bearer` when API_KEY is configured.

| Method | Endpoint | Purpose |
|---|---|---|
| GET | /api/health | Public health |
| GET | /api/status | Connection state |
| GET | /api/connection | Device status |
| GET | /api/qr | QR data URL |
| GET | /api/pairing-code?phone=91... | Pairing code |
| POST | /api/connect | Start connection |
| POST | /api/disconnect | Disconnect socket |
| POST | /api/logout | Log out WhatsApp device |
| POST | /api/send-message | JSON phone,message |
| POST | /api/send-image | Multipart phone,media,caption |
| POST | /api/send-video | Multipart phone,media,caption |
| POST | /api/send-document | Multipart phone,media,caption |
| POST | /api/send-audio | Multipart phone,media |
| POST | /api/send-location | JSON phone,latitude,longitude |
| GET | /api/contacts | List contacts |
| POST | /api/contacts/import | CSV file import |
| POST | /api/send-csv | CSV, message, optional media; consent required, max 20 |
| GET | /api/chats | Locally stored chats |
| GET | /api/groups | Participating groups |
| GET | /api/messages | Local message history |
| GET | /api/statistics | Message and API counts |
| GET | /api/logs | Activity log |
| GET | /api/version | Runtime version |
| GET | /api/uptime | Process uptime |
| POST | /api/webhook/test | Test webhook |
| GET | /api/system | Runtime health |
| GET | /api/usage | API request metrics |
| GET | /api/settings | Runtime configuration |

## JavaScript Fetch
```js
const r=await fetch(BASE+'/api/send-message',{method:'POST',headers:{'content-type':'application/json','x-api-key':API_KEY},body:JSON.stringify({phone:'919876543210',message:'Hello'})});
console.log(await r.json());
```
## Node.js
```js
const r=await fetch(process.env.RB_URL+'/api/status',{headers:{'x-api-key':process.env.RB_API_KEY}});
console.log(await r.json());
```
## PHP cURL
```php
$ch=curl_init($base.'/api/send-message');
curl_setopt_array($ch,[CURLOPT_POST=>true,CURLOPT_RETURNTRANSFER=>true,CURLOPT_HTTPHEADER=>['Content-Type: application/json','x-api-key: '.$key],CURLOPT_POSTFIELDS=>json_encode(['phone'=>'919876543210','message'=>'Hello'])]);
echo curl_exec($ch);
```
## Python Requests
```python
import requests
r=requests.post(BASE+'/api/send-message',headers={'x-api-key':API_KEY},json={'phone':'919876543210','message':'Hello'},timeout=20)
print(r.json())
```

Message history is limited to events observed while the service is connected; complete historic sync is not guaranteed.
