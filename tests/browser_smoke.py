"""Optional browser integration test: pip install playwright pillow; install Chromium.
Simulates consenting test devices, not an Android hardware test.
"""
import io,json,os,subprocess,time,urllib.request,threading
from pathlib import Path
from PIL import Image
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
BASE='http://127.0.0.1:18808'
ENV=dict(os.environ,PORT='18808',ADMIN_ID='test-admin',ADMIN_PASSWORD='test-password-123',SESSION_SECRET='test-only-secret-01234567890123456789',ENROLLMENT_KEY='test-only-enrollment-01234567890123456789')
def req(path,data=None,token=None,typ='application/json'):
    h={'Content-Type':typ}
    if token:h['Authorization']='Bearer '+token
    if isinstance(data,dict):data=json.dumps(data).encode()
    return urllib.request.urlopen(urllib.request.Request(BASE+path,data=data,headers=h),timeout=3).read()
proc=subprocess.Popen(['node','server/server.js'],cwd=ROOT,env=ENV,stdout=subprocess.DEVNULL)
stop=threading.Event()
try:
    for _ in range(40):
        try: req('/health');break
        except Exception:time.sleep(.1)
    devices=[json.loads(req('/api/session',{'name':name,'control':True,'key':ENV['ENROLLMENT_KEY']})) for name in ['Test A','Test B']]
    b=io.BytesIO();Image.new('RGB',(180,360),(40,120,200)).save(b,'JPEG');jpeg=b.getvalue()
    def feed():
        while not stop.is_set():
            for d in devices:
                path='/api/session/'+d['id'];req(path+'/frame',jpeg,d['device'],'image/jpeg');req(path+'/readiness',{'inputReady':True,'darkFrame':False},d['device'])
            stop.wait(.5)
    t=threading.Thread(target=feed,daemon=True);t.start()
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH','/usr/bin/chromium'),args=['--no-sandbox'])
        context=browser.new_context(); page=context.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto(BASE);page.locator('#id').fill(ENV['ADMIN_ID']);page.locator('#password').fill(ENV['ADMIN_PASSWORD']);page.get_by_role('button',name='Masuk').click();page.locator('#pair').wait_for()
        popups=[]
        for i,d in enumerate(devices):
            page.locator('#code').fill(d['id']+':'+d['operator']);page.locator('#pairButton').click();row=page.locator('.device-row').nth(i);row.wait_for()
            with page.expect_popup() as pi:row.get_by_role('button',name='Buka Pop Up').click()
            popup=pi.value;popup.on('pageerror',lambda e:errors.append(str(e)));popup.locator('#screen').wait_for(state='visible',timeout=10000);popup.wait_for_function("document.querySelector('#status').textContent.includes('kontrol siap')")
            assert popup.url==BASE+'/device';assert popup.locator('#deviceName').inner_text()==['Test A','Test B'][i];popups.append(popup)
        assert page.locator('img').count()==0
        assert page.locator('#total').inner_text()=='2'
        # Opening a second window does not replace the first. Closing one leaves the other active.
        popups[0].close();popups[1].locator('#screen').wait_for(state='visible')
        page.get_by_role('button',name='Keluar').click();page.locator('#login').wait_for();assert popups[1].is_closed();assert not errors,errors
        browser.close()
    print('PASS: login, two separate popups, decoded frames, independent close, logout, no JS errors')
finally:
    stop.set();proc.terminate();proc.wait(timeout=5)
