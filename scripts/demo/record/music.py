# Original background track for the demo video: 96 bpm, pad, arpeggio, bass and soft drums.
# Every sound is synthesized below (no samples, loops or recordings). Usage: python3 music.py out.wav
import math, wave, array, random
SR=44100; DUR=58.5; N=int(SR*DUR); BPM=96; B=60/BPM; BAR=4*B
L=array.array('f',[0.0])*N; R=array.array('f',[0.0])*N
random.seed(11)
def hz(n): return 440*2**((n-69)/12)
def add(i,v,pan):
    if 0<=i<N: L[i]+=v*(1-pan); R[i]+=v*pan
# intensity: intro 0-10s, full 10-48s, outro 48s+
def drums_on(t): return 10.0<=t<48.0
def full(t): return min(1,max(0,(t-8)/2))*min(1,max(0,(50-t)/2)) if t<50 else 0.0
# progression, 2 bars each: Fmaj7, G6, Em7, Am9
prog=[([41,45,48,52,57],41),([43,47,50,52,55],43),([40,43,47,50,55],40),([45,48,52,55,59],45)]
CH=2*BAR; nch=math.ceil(DUR/CH)
for c in range(nch):
    notes,root=prog[c%4]; t0=c*CH
    # pad (slow swell, overlap)
    s0=int(max(0,t0-0.8)*SR); s1=int(min(DUR,t0+CH+0.8)*SR); T=(s1-s0)/SR
    for n in notes[:4]:
        for det,pan in ((-0.1,0.25),(0.1,0.75)):
            w=2*math.pi*hz(n+12)*2**(det/12)/SR; ph=random.random()*6.3
            for i in range(s0,s1):
                t=(i-s0)/SR; env=min(1,t/1.5)*min(1,(T-t)/1.5)
                v=0.016*env*(math.sin(w*i+ph)+0.3*math.sin(2*w*i+ph)+0.1*math.sin(3*w*i+ph))
                L[i]+=v*(1-pan); R[i]+=v*pan
    # arp, 16th-ish (eighths) over upper notes
    seq=[0,2,4,3,1,3,4,2]
    for k in range(16):
        t=t0+k*B/2
        if t>=DUR: break
        n=notes[seq[k%8]]+24 if k%8!=7 else notes[4]+24
        w=2*math.pi*hz(n)/SR; st=int(t*SR); pan=0.3 if k%2 else 0.7
        amp=0.032 if t<10 or t>48 else 0.026
        for j in range(int(0.9*SR)):
            env=math.exp(-j/SR*4.0)*min(1,j/(0.003*SR))
            add(st+j, amp*env*(math.sin(w*j)+0.2*math.sin(2*w*j)*math.exp(-j/SR*8)), pan)
    # bass: root on beats 1 and 3-and, fifth on 4
    for beat,off,ln in ((0,0,1.3),(2.5,0,0.45),(3,7,0.6),(4,0,1.3),(6.5,0,0.45),(7,12,0.6)):
        t=t0+beat*B
        if t>=DUR: break
        g=full(t)
        if g<=0: continue
        w=2*math.pi*hz(root-12+off)/SR; st=int(t*SR)
        for j in range(int(ln*SR)):
            tt=j/SR; env=min(1,tt/0.01)*math.exp(-tt*1.2)*min(1,(ln-tt)/0.05)
            add(st+j, 0.09*g*env*(math.sin(w*j)+0.35*math.sin(2*w*j)), 0.5)
# drums
nb=int(DUR/B)
for b in range(nb):
    t=b*B
    if not drums_on(t): continue
    st=int(t*SR)
    if b%4 in (0,2) or (b%8==7):   # soft kick
        for j in range(int(0.35*SR)):
            tt=j/SR; fr=50+90*math.exp(-tt*28)
            add(st+j, 0.20*math.exp(-tt*9)*math.sin(2*math.pi*(50*tt+90*(1-math.exp(-tt*28))/28)),0.5)
    if b%4 in (1,3):   # clap-ish snare: filtered noise
        prev=0.0
        for j in range(int(0.22*SR)):
            tt=j/SR; x=random.uniform(-1,1); hp=x-prev; prev=x
            add(st+j, 0.045*math.exp(-tt*18)*hp,0.5)
    for h in (0,0.5):  # hats
        sh=int((t+h*B)*SR); prev=0.0; a=0.018 if h else 0.011
        for j in range(int(0.06*SR)):
            x=random.uniform(-1,1); hp=x-prev; prev=x
            add(sh+j, a*math.exp(-j/SR*60)*hp, 0.62)
# soft riser into the drop at 10s and a shimmer at the end
for j in range(int(2.0*SR)):
    tt=j/SR; i=int(8.0*SR)+j; x=random.uniform(-1,1)
    add(i, 0.02*(tt/2.0)**2*x, 0.5)
out=array.array('h')
peak=max(max(abs(x) for x in L),max(abs(x) for x in R)); g=0.9/peak
for i in range(N):
    out.append(int(L[i]*g*32767)); out.append(int(R[i]*g*32767))
import sys
with wave.open(sys.argv[1] if len(sys.argv)>1 else 'music.wav','wb') as wv:
    wv.setnchannels(2); wv.setsampwidth(2); wv.setframerate(SR); wv.writeframes(out.tobytes())
