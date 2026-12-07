"""Optional browser integration test: pip install playwright pillow; install Chromium.
Simulates consenting test devices, not an Android hardware test.
"""
import io,json,os,subprocess,time,urllib.request,threading
from pathlib import Path
from PIL import Image
from playwright.sync_api import expect, sync_playwright
ROOT=Path(__file__).resolve().parents[1]
BASE='http://127.0.0.1:18808'
ENV=dict(os.environ,PORT='18808',ADMIN_ID='test-admin',ADMIN_PASSWORD='test-password-123',SESSION_SECRET='test-only-secret-01234567890123456789',ENROLLMENT_KEY='test-only-enrollment-01234567890123456789')
def req(path,data=None,token=None,typ='application/json',extra=None):
    h={'Content-Type':typ,**(extra or {})}
    if token:h['Authorization']='Bearer '+token
    if isinstance(data,dict):data=json.dumps(data).encode()
    return urllib.request.urlopen(urllib.request.Request(BASE+path,data=data,headers=h),timeout=3).read()
proc=subprocess.Popen(['node','server/server.js'],cwd=ROOT,env=ENV,stdout=subprocess.DEVNULL)
rtc_test=os.getenv('TOGE_TEST_RTC') == '1'
rtc_fixture=os.getenv('TOGE_TEST_MEDIA_FIXTURE') == '1'
fixture_epoch=1
fixture_feed=True
fixture_jpeg=threading.Event()
fixture_jpeg.set()
stop=threading.Event()
pause=threading.Event()
try:
    for _ in range(40):
        try: req('/health');break
        except Exception:time.sleep(.1)
    devices=[json.loads(req('/api/session',{'name':name,'control':True,'protocol':4,'rtc':(rtc_test or rtc_fixture) and name=='Test B','rtcControl':rtc_fixture and name=='Test B','key':ENV['ENROLLMENT_KEY']})) for name in ['Test A','Test B']]
    b=io.BytesIO();Image.new('RGB',(180,360),(40,120,200)).save(b,'JPEG');jpeg=b.getvalue()
    seen = []
    def feed():
        while not stop.is_set():
            if pause.is_set():
                stop.wait(.15);continue
            for i,d in enumerate(devices):
                if rtc_fixture and i == 1 and not fixture_jpeg.is_set():continue
                path='/api/session/'+d['id']
                req(path+'/frame',jpeg,d['device'],'image/jpeg',
                    {'X-TOGE-Ready':'1','X-TOGE-Dark':'0','X-TOGE-Orientation':'0'})
            stop.wait(.95 if os.getenv('TOGE_TEST_BLOCK_STREAM') == '1' else .5)
    def input_device():
        while not stop.is_set():
            for d in devices:
                path='/api/session/'+d['id']
                for cmd in json.loads(req(path+'/commands',token=d['device']))['commands']:
                    seen.append((cmd['id'],cmd['type'],cmd.get('x'),cmd.get('y')))
                    outcome = {'ok':True,'id':cmd['id'],'executionMs':5}
                    if cmd['type'] == 'home': outcome.update(ok=False, reason='GESTURE_CANCELLED')
                    req(path+'/result',outcome,d['device'])
            stop.wait(.07)
    def fixture_sender():
        d=devices[1]
        path='/api/session/'+d['id']
        offer_id, peer_epoch, sequence = None, 0, 0
        while not stop.is_set():
            state=json.loads(req(path+'/rtc',token=d['device']))
            signal=state['signal']
            if signal:
                if signal['id'] != offer_id:
                    offer_id,peer_epoch=signal['id'],fixture_epoch
                    req(path+'/rtc',{'id':offer_id,'sdp':signal['sdp']},d['device'])
                epoch=fixture_epoch
                sequence+=4
                req(path+'/rtc-metrics',dict(id=offer_id,epoch=epoch,peerEpoch=peer_epoch,
                    orientation=epoch-1,width=480 if epoch==1 else 960,height=960 if epoch==1 else 480,
                    ageMs=5 if fixture_feed else 1500,inputReady=fixture_feed,dark=False,
                    sequence=sequence,submitted=sequence,encoded=sequence,bytes=sequence*500,
                    jpeg=0,ice='completed'),d['device'])
            stop.wait(.15)
    if rtc_fixture:
        threading.Thread(target=fixture_sender,daemon=True).start()
    command_thread=threading.Thread(target=input_device,daemon=True);command_thread.start()
    t=threading.Thread(target=feed,daemon=True);t.start()
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH','/usr/bin/chromium'),args=['--no-sandbox','--force-webrtc-ip-handling-policy=default_public_and_private_interfaces','--allow-loopback-in-peer-connection','--disable-features=WebRtcHideLocalIpsWithMdns'])
        context=browser.new_context()
        if rtc_fixture:
            context.add_init_script(path=ROOT/'tests/browser_rtc_fixture.js')
        if rtc_test and os.getenv('TOGE_TEST_FORCE_RELAY') == '1':
            context.add_init_script('''
                window.RTCPeerConnection = class extends window.RTCPeerConnection {
                    constructor(config) {
                        super({...config, iceTransportPolicy: 'relay'});
                    }
                };
            ''')
        page=context.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto(BASE+('/?ice=relay' if os.getenv('TOGE_TEST_FORCE_RELAY') == '1' else ''));page.locator('#id').fill(ENV['ADMIN_ID']);page.locator('#password').fill(ENV['ADMIN_PASSWORD']);page.get_by_role('button',name='Masuk').click();page.locator('#pair').wait_for()
        if os.getenv('TOGE_TEST_BLOCK_STREAM') == '1':
            context.route('**/stream', lambda route: route.abort())
        popups=[]
        for i,d in enumerate(devices):
            page.locator('#code').fill(d['id']+':'+d['operator']);page.locator('#pairButton').click();row=page.locator('.device-row').nth(i);row.wait_for()
            with page.expect_popup() as pi:row.get_by_role('button',name='Buka Pop Up').click()
            popup=pi.value;popup.on('pageerror',lambda e:errors.append(str(e)));popup.locator('#screen').wait_for(state='visible',timeout=10000);popup.wait_for_function("document.querySelector('#status').textContent.includes('kontrol siap')")
            assert popup.url.startswith(BASE+'/device');assert popup.locator('#deviceName').inner_text()==['Test A','Test B'][i];popups.append(popup)
        if rtc_test:
            sender=context.new_page()
            popups[1].on('console',lambda message: print(message.text) if message.type=='warning' else None)
            sender.goto(BASE)
            sender.evaluate((ROOT/'tests/webrtc_sender.js').read_text(), devices[1])
            try:
                expect(popups[1].locator('#screenWrap')).to_have_class('screen-wrap rtc-live', timeout=15000)
            except AssertionError:
                print('Sender:',sender.evaluate('window.testSenderError'))
                print('Viewer:',popups[1].evaluate('({state:rtcPeer?.connectionState, ice:rtcPeer?.iceConnectionState, answer:!!rtcPeer?.remoteDescription, ready:rtcVideo.readyState, size:rtcVideo.videoWidth, local:rtcPeer?.localDescription?.sdp?.match(/a=candidate:/g)?.length, remote:rtcPeer?.remoteDescription?.sdp?.match(/a=candidate:/g)?.length})'))
                raise
            if os.getenv('TOGE_TEST_FORCE_RELAY') == '1':
                expect(popups[1].locator('#diag')).to_contain_text('WebRTC TURN',timeout=7000)
            popups[1].evaluate("() => { window.previousTestPeer = rtcPeer; rtcPeer.close(); }")
            deadline=time.monotonic()+24
            while not popups[1].evaluate("() => Boolean(rtcPeer && rtcPeer !== window.previousTestPeer && rtcPeer.connectionState === 'connected')"):
                assert time.monotonic()<deadline, 'WebRTC did not negotiate a replacement peer'
                time.sleep(.25)
            expect(popups[1].locator('#screenWrap')).to_have_class('screen-wrap rtc-live', timeout=10000)
        if rtc_fixture:
            fixture_jpeg.clear()
            popups[1].wait_for_function('() => rtcLive && rtcFps >= 20 && rtcControlsReady()',timeout=10000)
            popups[1].wait_for_function('() => Date.now() - frameAt > 1800 && rtcControlsReady()',timeout=6000)
            print('Canvas / compositor only:',popups[1].locator('#diag').inner_text())
        assert page.locator('img').count()==0
        assert page.locator('#total').inner_text()=='2'
        popups[1].bring_to_front()
        if rtc_test:
            popups[1].wait_for_function('() => rtcLive && rtcFps > 0')
            print('Video sample:', popups[1].locator('#diag').inner_text())
        target = popups[1].locator('#screenWrap')
        box = target.bounding_box()
        for i in range(20):
            popups[1].mouse.click(box['x'] + box['width'] / 2 - 20 + 2*i,
                                  box['y'] + box['height'] / 2)
        popups[1].wait_for_function("() => inputResults.filter(x => x.state === 'executed').length === 20",timeout=8000)
        assert [x[1] for x in seen] == ['tap'] * 20, seen
        assert len({x[0] for x in seen}) == 20
        assert list(x[2] for x in seen) == sorted(x[2] for x in seen)
        sample = popups[1].evaluate('inputResults.map(x => x.roundTripMs).sort((a,b)=>a-b)')
        print(f"20 mouse clicks in order, unique IDs, simulator confirmation p50={sample[9]} ms p95={sample[18]} ms")
        if rtc_fixture:
            before=popups[1].evaluate('() => rtcId')
            fixture_epoch=2
            popups[1].evaluate('() => window.fixtureRotate()')
            popups[1].wait_for_function('(id) => rtcId !== id && rtcVideo.videoWidth === 960 && rtcControlsReady()',arg=before,timeout=10000)
            target.click()
            popups[1].wait_for_function("() => inputResults.some(x => x.order === 21 && x.state === 'executed')")
            assert abs(seen[-1][2]-.5)<.02 and abs(seen[-1][3]-.5)<.02
            fixture_feed=False
            popups[1].evaluate('() => window.fixtureVideoPaused(true)')
            expect(popups[1].get_by_role('button',name='Home',exact=True)).to_be_disabled(timeout=4000)
            assert not popups[1].evaluate('() => rtcControlsReady()')
            restored=time.monotonic()
            fixture_feed=True
            popups[1].evaluate('() => window.fixtureVideoPaused(false)')
            popups[1].wait_for_function('() => rtcControlsReady()',timeout=6000)
            print(f'Fixture video/control resumed after {round((time.monotonic()-restored)*1000)} ms')
            # Lose HTTP signaling while the compositor can still render locally.
            ctx_session=popups[1].evaluate('() => session.id')
            popups[1].route('**/api/session/**',lambda route: route.abort())
            expect(popups[1].get_by_role('button',name='Home',exact=True)).to_be_disabled(timeout=4000)
            restored=time.monotonic()
            popups[1].unroute('**/api/session/**')
            popups[1].wait_for_function('() => rtcControlsReady()',timeout=6000)
            assert popups[1].evaluate('() => session.id')==ctx_session
            print(f'Fixture HTTP signaling resumed with same session after {round((time.monotonic()-restored)*1000)} ms')
        popups[1].get_by_role('button',name='Home',exact=True).click()
        expect(popups[1].locator('#notice')).to_contain_text("Sentuhan dibatalkan oleh Android.",timeout=8000)
        if rtc_test:
            assert sender.evaluate("window.testSenderError") is None
            sender.evaluate("window.stopTestSender()")
            expect(popups[1].locator('#screenWrap')).not_to_have_class('screen-wrap rtc-live', timeout=6000)
            expect(popups[1].locator('#screen')).to_be_visible()
        if rtc_fixture:
            fixture_jpeg.set()
            fixture_feed=False
            popups[1].evaluate('() => window.fixtureVideoPaused(true)')
            expect(popups[1].locator('#screenWrap')).not_to_have_class('screen-wrap rtc-live',timeout=6000)
            expect(popups[1].locator('#screen')).to_be_visible()
        pause.set()
        expect(popups[1].locator('#screen')).to_have_class('is-stale',timeout=5000)
        assert popups[1].get_by_role('button',name='Home',exact=True).is_disabled()
        pause.clear()
        popups[1].locator('#screen').wait_for(state='visible',timeout=5000)
        expect(popups[1].locator('#screen')).not_to_have_class('is-stale',timeout=5000)
        # Opening a second window does not replace the first. Closing one leaves the other active.
        popups[0].close();popups[1].locator('#screen').wait_for(state='visible')
        page.get_by_role('button',name='Keluar').click();page.locator('#login').wait_for();assert popups[1].is_closed();assert not errors,errors
        browser.close()
    if rtc_test: print('PASS: real Chromium WebRTC video, reconnection and JPEG fallback')
    print('PASS: login, two separate popups, decoded frames, confirmed input, stale-frame gate, resumed frames, independent close, logout, no JS errors')
finally:
    stop.set();proc.terminate();proc.wait(timeout=5)
