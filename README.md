# CSEN503-Project
Messaging App Project, using Laptop as Server and Phones as Clients

Steps to use current prototype so far:
1. install node js from https://nodejs.org/en
2. clone the src folder on your device
3. open the folder in VS (or your preferred IDE)
4. run the following in the terminal to make sure node js is properly installed:

    node -v	///returns node version, otherwise would say not found
    
    npm -v  ///returns npm version, otherwise would say not found
    
    npm install	///installs libraries from package
    
5. run the server.js file, make sure you run it without debugging (you can run "node server.js" on terminal), should say server is running on port 3000
6. using your laptop's ipv4 address (suppose XXX.XXX.X) use a browser on the same device or any other device connected SAME WIFI NETWORK and type the following in the browser:
    http://XXX.XXX.X:3000
