"""Run after npm run build with Python Playwright, Node 24 and Chromium."""
import json, os, secrets, shutil, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

company = dict(id="test", name="Demo")
stamp = "2026-12-12T14:00:00Z"
def message(i):
    return dict(id="m"+i, sessionId=i, message="Consulta "+i, authorType="customer",
                sender="customer", messageType="text", providerMessageId="wamid."+i, createdAt=stamp)
sessions = [dict(id=i, companyId="test", customerPhone="300000000"+i, context=dict(channel="whatsapp"),
                 attentionStatus="human", pendingCount=0, lastMessageAt=stamp, lastMessage=message(i))
            for i in ("1","2")]
posts = []
class Mock(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def respond(self, **fields):
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(ok=True,company=company,**fields)).encode())
    def do_GET(self):
        path = urlparse(self.path).path
        for row in sessions:
            if path == "/inbox/"+row["id"]:
                return self.respond(session=row,messages=[message(row["id"])])
        self.respond(sessions=sessions)
    def do_POST(self):
        posts.append((self.path,json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
        time.sleep(.2)
        self.respond()

def check(browser,width,token):
    posts.clear()
    page=browser.new_page(viewport={"width":width,"height":844}, is_mobile=width<600,has_touch=width<600)
    page.set_default_timeout(4500)
    url="http://127.0.0.1:3419"
    page.context.add_cookies([dict(name="chatpro_inbox_session",value=token,url=url)])
    page.route("**/*",lambda r:r.abort() if not r.request.url.startswith(url+"/") else
               r.fulfill(json={"ok":True}) if "/api/" in r.request.url and urlparse(r.request.url).path!="/api/inbox" else r.continue_())
    page.on("pageerror",lambda e: print(str(e)[:120]))
    page.goto(url)
    rows=page.locator(".conversation-row")
    reply=page.locator(".mw1-message-reply-action")
    preview=page.locator(".mw1-reply-target")
    box=page.locator(".reply-box textarea")
    def choose(n):
        if width<600 and reply.count():
            page.get_by_label("Volver a la lista de chats").click()
        rows.filter(has_text="Consulta "+n).first.click()
        expect(page.locator(".message-bubble").first).to_contain_text("Consulta "+n)
    try:
        choose("1")
        box.fill("Borrador")
        reply.click()
        expect(preview).to_contain_text("Consulta 1")
        page.get_by_label("Cancelar respuesta citada").click()
        expect(box).to_have_value("Borrador")
        reply.click()
        choose("2")
        expect(preview).to_have_count(0)
        choose("1")
        expect(box).to_have_value("Borrador")
        expect(preview).to_have_count(0)
        reply.tap() if width<600 else reply.click()
        expect(preview).to_be_in_viewport()
        expect(box).to_be_in_viewport()
        assert preview.bounding_box()["y"] < box.bounding_box()["y"]
        box.press("Enter")
        box.press("Enter")
        expect(preview).to_have_count(0)
        expect(page.locator(".message-bubble").last).to_contain_text("Consulta 1")
        assert len(posts)==1 and "returnConversation=false" in posts[0][0], posts
        assert posts[0][1]["replyToProviderMessageId"]=="wamid.1" and posts[0][1]["message"]=="Borrador"
        print(width,"PASS",posts)
    except Exception:
        print(page.url,page.locator("body").inner_text()[-420:])
        raise
    finally:
        page.close()

with ThreadingHTTPServer(("127.0.0.1",0),Mock) as mock:
    threading.Thread(target=mock.serve_forever,daemon=True).start()
    env=dict(os.environ,CHATPRO_INBOX_SESSION_SECRET=secrets.token_hex(32),CHATPRO_INBOX_KEY="test",
             CHATPRO_API_URL="http://127.0.0.1:"+str(mock.server_port))
    token=subprocess.check_output(["node","--input-type=module","-e","""
import {createInboxSessionToken} from './app/lib/inbox-auth.ts';
console.log(await createInboxSessionToken({type:'user',userId:'test',companyId:'test',companySlug:'demo',
companyName:'Demo',fullName:'Demo',roleKey:'owner',roleName:'Owner'}))"""],env=env,text=True).strip()
    server=subprocess.Popen(["node_modules/.bin/next","start","-H","127.0.0.1","-p","3419"],env=env)
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv("CHROME") or shutil.which("chromium"))
            for width in [1440,390]: check(browser,width,token)
            browser.close()
    finally:
        server.terminate()
        server.wait()
        mock.shutdown()
