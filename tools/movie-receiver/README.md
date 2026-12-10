# Movies Receiver

Save a stream you can export as a single MKV with the selected subtitles. Run the
receiver on a computer on the same local network as the TV.

Install Node.js 22 or newer and put `ffmpeg` and `ffprobe` on your PATH. From
this directory, run:

```sh
npm ci
npm start
```

By default, exports go to your Downloads folder and the TV shows your computer’s
hostname. To choose another folder or display name, run:

```sh
npm start -- --output "/path/to/Movies" --name "My computer"
```

The receiver
advertises its name over mDNS while it runs. Start the movie on the TV, select
subtitles, and choose **Save** in the player controls. Pick the receiver to start the export. While it runs, any
device on the same local network can submit a job.

The receiver handles one export at a time and prints the location of the
finished MKV. It downloads the selected tracks into temporary local parts, then
assembles those parts into one MKV with subtitles. Video and audio are copied
without re-encoding. Allow room for both the parts and the final file during assembly. Wait for the export to finish before stopping the receiver with Ctrl-C.

The receiver opens the selected stream directly. A source that expires or only
accepts connections from the TV can fail on the receiver. Choose a working
source and try again. Discovery requires multicast on the local network.
